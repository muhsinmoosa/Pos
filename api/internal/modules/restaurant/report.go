package restaurant

import (
	"context"

	"github.com/jackc/pgx/v5"

	"github.com/muhsinmoosa/pos/api/internal/money"
	"github.com/muhsinmoosa/pos/api/internal/qty"
)

type ChannelSales struct {
	Channel string `json:"channel"` // dine_in, takeaway, delivery, swiggy, zomato…
	Orders  int    `json:"orders"`
	Total   int64  `json:"total"`
}

type ItemSales struct {
	ItemID   *string `json:"itemId"`
	Name     string  `json:"name"`
	Quantity float64 `json:"quantity"`
	Amount   int64   `json:"amount"`
}

type Consumption struct {
	IngredientID string  `json:"ingredientId"`
	Name         string  `json:"name"`
	Unit         string  `json:"unit"`
	Quantity     float64 `json:"quantity"` // used by KOTs that day (net of cancelled tickets)
	Cost         int64   `json:"cost"`     // quantity × the ingredient's current cost
}

// DailyReport is an outlet's day (in its time zone): orders closed that day, money taken, best sellers, and what
// the kitchen used.
type DailyReport struct {
	Date        string           `json:"date"`
	Orders      int              `json:"orders"` // paid
	Covers      int              `json:"covers"`
	Subtotal    int64            `json:"subtotal"`
	Discount    int64            `json:"discount"`
	Tax         int64            `json:"tax"`
	Total       int64            `json:"total"`
	AverageBill int64            `json:"averageBill"`
	Cancelled   int              `json:"cancelled"`
	Running     int              `json:"running"` // open or billed right now
	ByChannel   []ChannelSales   `json:"byChannel"`
	Payments    map[string]int64 `json:"payments"` // by method, net of change
	TopItems    []ItemSales      `json:"topItems"`
	Consumption []Consumption    `json:"consumption"`
	FoodCost    int64            `json:"foodCost"`
}

func (s *Service) Daily(ctx context.Context, userID, storeID, date string) (DailyReport, error) {
	if err := s.biz.RequireStore(ctx, userID, CanViewRestaurantReports, storeID); err != nil {
		return DailyReport{}, err
	}
	from, to, day, err := s.day(ctx, storeID, date)
	if err != nil {
		return DailyReport{}, err
	}
	r := DailyReport{Date: day, ByChannel: []ChannelSales{}, TopItems: []ItemSales{}, Consumption: []Consumption{},
		Payments: map[string]int64{"cash": 0, "card": 0, "upi": 0, "online": 0, "account": 0, "points": 0, "voucher": 0, "other": 0}}
	closed := `o.store_id = $1 AND o.status = 'paid' AND o.closed_at >= $2 AND o.closed_at < $3`
	if err := s.pool.QueryRow(ctx, `SELECT count(*), COALESCE(sum(covers), 0), COALESCE(sum(subtotal), 0), COALESCE(sum(discount), 0),
		COALESCE(sum(tax), 0), COALESCE(sum(total), 0),
		(SELECT count(*) FROM restaurant_orders c WHERE c.store_id = $1 AND c.status = 'cancelled' AND c.closed_at >= $2 AND c.closed_at < $3),
		(SELECT count(*) FROM restaurant_orders c WHERE c.store_id = $1 AND c.status IN ('open', 'billed'))
		FROM restaurant_orders o WHERE `+closed, storeID, from, to).
		Scan(&r.Orders, &r.Covers, &r.Subtotal, &r.Discount, &r.Tax, &r.Total, &r.Cancelled, &r.Running); err != nil {
		return r, err
	}
	if r.Orders > 0 {
		r.AverageBill = money.DivRound(r.Total, int64(r.Orders))
	}
	rows, err := s.pool.Query(ctx, `SELECT CASE WHEN o.type = 'online' THEN o.channel ELSE o.type END, count(*), sum(o.total)
		FROM restaurant_orders o WHERE `+closed+` GROUP BY 1 ORDER BY 3 DESC`, storeID, from, to)
	if err != nil {
		return r, err
	}
	if r.ByChannel, err = pgx.CollectRows(rows, func(row pgx.CollectableRow) (ChannelSales, error) {
		var c ChannelSales
		return c, row.Scan(&c.Channel, &c.Orders, &c.Total)
	}); err != nil {
		return r, err
	}
	rows, err = s.pool.Query(ctx, `SELECT p.method, sum(p.amount) FROM restaurant_payments p JOIN restaurant_orders o ON o.id = p.order_id
		WHERE o.store_id = $1 AND p.created_at >= $2 AND p.created_at < $3 GROUP BY p.method`, storeID, from, to)
	if err != nil {
		return r, err
	}
	for rows.Next() {
		var m string
		var a int64
		if err := rows.Scan(&m, &a); err != nil {
			rows.Close()
			return r, err
		}
		r.Payments[m] = a
	}
	rows.Close()
	var change int64
	if err := s.pool.QueryRow(ctx, `SELECT COALESCE(sum(o.change), 0) FROM restaurant_orders o WHERE `+closed, storeID, from, to).Scan(&change); err != nil {
		return r, err
	}
	r.Payments["cash"] -= change

	rows, err = s.pool.Query(ctx, `SELECT l.item_id, max(l.name), sum(l.quantity_milli), sum(l.unit_price * l.quantity_milli / 1000)
		FROM restaurant_order_lines l JOIN restaurant_orders o ON o.id = l.order_id
		WHERE `+closed+` AND NOT l.voided GROUP BY l.item_id, CASE WHEN l.item_id IS NULL THEN l.name END
		ORDER BY 4 DESC LIMIT 15`, storeID, from, to)
	if err != nil {
		return r, err
	}
	if r.TopItems, err = pgx.CollectRows(rows, func(row pgx.CollectableRow) (ItemSales, error) {
		var it ItemSales
		var m int64
		err := row.Scan(&it.ItemID, &it.Name, &m, &it.Amount)
		it.Quantity = qty.FromMilli(m)
		return it, err
	}); err != nil {
		return r, err
	}
	rows, err = s.pool.Query(ctx, `SELECT g.id, g.name, g.unit, -sum(m.change_milli), g.cost
		FROM restaurant_stock_movements m JOIN restaurant_ingredients g ON g.id = m.ingredient_id
		WHERE m.store_id = $1 AND m.reason IN ('kot', 'kot_cancelled') AND m.created_at >= $2 AND m.created_at < $3
		GROUP BY g.id HAVING sum(m.change_milli) <> 0 ORDER BY 4 DESC`, storeID, from, to)
	if err != nil {
		return r, err
	}
	if r.Consumption, err = pgx.CollectRows(rows, func(row pgx.CollectableRow) (Consumption, error) {
		var c Consumption
		var m, unitCost int64
		err := row.Scan(&c.IngredientID, &c.Name, &c.Unit, &m, &unitCost)
		c.Quantity, c.Cost = qty.FromMilli(m), qty.Amount(unitCost, m)
		return c, err
	}); err != nil {
		return r, err
	}
	for _, c := range r.Consumption {
		r.FoodCost += c.Cost
	}
	return r, nil
}
