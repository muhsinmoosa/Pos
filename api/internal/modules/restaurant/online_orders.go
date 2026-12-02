package restaurant

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"

	"github.com/muhsinmoosa/pos/api/internal/apperr"
	"github.com/muhsinmoosa/pos/api/internal/business"
	"github.com/muhsinmoosa/pos/api/internal/modules/restaurant/online"
	"github.com/muhsinmoosa/pos/api/internal/qty"
)

// The restaurant implements online.Restaurant: online orders are restaurant orders of type "online".
var _ online.Restaurant = (*Service)(nil)

// Online statuses, in order. Cancelled can follow placed, accepted and ready.
const (
	onlinePlaced     = "placed"
	onlineAccepted   = "accepted"
	onlineReady      = "ready"
	onlineDispatched = "dispatched"
	onlineCompleted  = "completed"
	onlineCancelled  = "cancelled"
)

// onlineNext lists the statuses staff may move an online order to.
var onlineNext = map[string][]string{
	onlinePlaced:     {onlineAccepted, onlineCancelled},
	onlineAccepted:   {onlineReady, onlineCancelled},
	onlineReady:      {onlineDispatched, onlineCompleted, onlineCancelled},
	onlineDispatched: {onlineCompleted},
}

// staffStatuses are the statuses staff can set.
var staffStatuses = map[string]bool{onlineAccepted: true, onlineReady: true, onlineDispatched: true, onlineCompleted: true,
	onlineCancelled: true}

// onlineRank orders statuses for updates from providers: they only move orders forward.
var onlineRank = map[string]int{onlinePlaced: 0, onlineAccepted: 1, onlineReady: 2, onlineDispatched: 3, onlineCompleted: 4}

// OnlineMenu is the outlet's menu for the online package: every active dish, orderable or not.
func (s *Service) OnlineMenu(ctx context.Context, storeID string) ([]online.MenuItem, error) {
	items, err := s.outletMenu(ctx, s.pool, storeID, nil)
	if err != nil {
		return nil, err
	}
	rows, err := s.pool.Query(ctx, `SELECT c.id, c.name FROM restaurant_categories c JOIN stores st ON st.business_id = c.business_id
		WHERE st.id = $1`, storeID)
	if err != nil {
		return nil, err
	}
	cats := map[string]string{}
	for rows.Next() {
		var id, name string
		if err := rows.Scan(&id, &name); err != nil {
			rows.Close()
			return nil, err
		}
		cats[id] = name
	}
	rows.Close()
	bid, err := s.biz.StoreBusiness(ctx, storeID)
	if err != nil {
		return nil, err
	}
	out := make([]online.MenuItem, 0, len(items))
	for _, it := range items {
		if !sellsOn(it.Outlet, "online") {
			continue // not sold online (menus by channel)
		}
		m := online.MenuItem{Ref: it.ID, Name: it.Name, SKU: it.ShortCode, CategoryRef: "uncategorized", Category: "Other",
			Price: it.Outlet.Price, TaxRateBps: it.TaxRateBps, FoodType: it.FoodType, InStock: it.Outlet.Available,
			PackagingCharge: it.PackagingCharge}
		if it.CategoryID != nil {
			m.CategoryRef, m.Category = *it.CategoryID, cats[*it.CategoryID]
		}
		if it.TaxRateID != nil {
			if r, ok, err := s.biz.TaxRate(ctx, s.pool, bid, *it.TaxRateID); err == nil && ok {
				m.TaxRateBps = r.TotalBps(false)
			}
		}
		for _, v := range it.Variants {
			m.Variants = append(m.Variants, online.MenuOption{Ref: v.ID, Name: v.Name, Price: v.Price})
		}
		for _, g := range it.AddonGroups {
			mg := online.MenuOptionGroup{Ref: g.ID, Name: g.Name, Min: g.MinSelect, Max: g.MaxSelect}
			for _, a := range g.Addons {
				mg.Options = append(mg.Options, online.MenuOption{Ref: a.ID, Name: a.Name, Price: a.Price})
			}
			m.AddonGroups = append(m.AddonGroups, mg)
		}
		out = append(out, m)
	}
	return out, rows.Err()
}

func clip(s string, n int) string {
	s = strings.TrimSpace(s)
	if utf8.RuneCountInString(s) <= n {
		return s
	}
	return string([]rune(s)[:n])
}

// IngestOrder records an order from a provider as a restaurant order (type online, status placed). Lines of dishes
// on our menu keep their station and tax rate; prices are what the platform charged.
func (s *Service) IngestOrder(ctx context.Context, c online.Conn, e online.OrderEvent, payload []byte) (string, bool, error) {
	if e.ExternalID == "" || len(e.ExternalID) > 100 {
		return "", false, online.Permanent("order: missing or long external id")
	}
	if len(e.Lines) == 0 || len(e.Lines) > 200 {
		return "", false, online.Permanent("order: 1–200 lines")
	}
	platform := strings.ToLower(clip(e.Platform, 40))
	if platform == "" && len(c.Platforms) > 0 {
		platform = c.Platforms[0]
	}
	if platform == "" {
		platform = "online"
	}
	refs := []string{}
	for _, l := range e.Lines {
		if apperr.IsUUID(l.ItemRef) {
			refs = append(refs, strings.ToLower(l.ItemRef))
		}
	}
	type known struct {
		station, taxCode string
		tax              int
		rateID           *string
		rate             []byte
	}
	items := map[string]known{}
	if len(refs) > 0 {
		rows, err := s.pool.Query(ctx, `SELECT id, station, tax_rate_bps, tax_rate_id, tax_code FROM restaurant_items
			WHERE business_id = $1 AND id = ANY($2::uuid[])`, c.BusinessID, refs)
		if err != nil {
			return "", false, err
		}
		for rows.Next() {
			var id string
			var k known
			if err := rows.Scan(&id, &k.station, &k.tax, &k.rateID, &k.taxCode); err != nil {
				rows.Close()
				return "", false, err
			}
			items[id] = k
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return "", false, err
		}
		for id, k := range items {
			if k.rateID == nil {
				continue
			}
			r, ok, err := s.biz.TaxRate(ctx, s.pool, c.BusinessID, *k.rateID)
			if err != nil {
				return "", false, err
			}
			if ok {
				k.rate, _ = json.Marshal(r)
				k.tax = r.TotalBps(false)
				items[id] = k
			}
		}
	}
	if !json.Valid(payload) {
		payload = []byte("{}")
	}
	placedAt := e.PlacedAt
	if placedAt.IsZero() {
		placedAt = s.now()
	}
	var id string
	created := false
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		err := tx.QueryRow(ctx, `SELECT id FROM restaurant_orders WHERE connection_id = $1 AND external_id = $2`, c.ID, e.ExternalID).Scan(&id)
		if err == nil {
			return nil // sent again
		}
		if !errors.Is(err, pgx.ErrNoRows) {
			return err
		}
		number, err := nextNumber(ctx, tx, c.StoreID, "next_order_no")
		if err != nil {
			return err
		}
		note := clip(e.Instructions, 500)
		var includeTax *bool // null: read prices the way the business enters them
		if e.PricesExcludeTax {
			f := false
			includeTax = &f
		}
		var platformTax *int64
		if e.Tax != 0 {
			platformTax = &e.Tax
		}
		err = tx.QueryRow(ctx, `INSERT INTO restaurant_orders (store_id, business_id, number, type, channel, customer_name,
			customer_phone, customer_address, note, connection_id, external_id, platform_order_id, online_status, payment_method,
			platform_total, payload, created_at, prices_include_tax, platform_charges, platform_discount, platform_tax)
			VALUES ($1, $2, $3, 'online', $4, $5, $6, $7, $8, $9, $10, $11, 'placed', $12, $13, $14, $15, $16, $17, $18, $19)
			ON CONFLICT (connection_id, external_id) DO NOTHING RETURNING id`,
			c.StoreID, c.BusinessID, number, platform, clip(e.CustomerName, 120), clip(e.CustomerPhone, 40),
			clip(e.CustomerAddress, 500), note, c.ID, e.ExternalID, clip(e.PlatformOrderID, 100), clip(e.PaymentMethod, 40),
			e.Total, payload, placedAt, includeTax, e.Charges, e.Discount, platformTax).Scan(&id)
		if errors.Is(err, pgx.ErrNoRows) { // the same order arrived twice at once
			return tx.QueryRow(ctx, `SELECT id FROM restaurant_orders WHERE connection_id = $1 AND external_id = $2`, c.ID, e.ExternalID).Scan(&id)
		}
		if err != nil {
			return err
		}
		created = true
		for i, l := range e.Lines {
			milli, ok := qty.ToMilli(l.Quantity)
			if !ok || milli <= 0 {
				return online.Permanent(fmt.Sprintf("order: line %d has quantity %v", i, l.Quantity))
			}
			var itemID *string
			station, tax, taxCode := "kitchen", 0, ""
			var rate []byte
			if k, ok := items[strings.ToLower(l.ItemRef)]; ok {
				ref := strings.ToLower(l.ItemRef)
				itemID, station, tax, taxCode, rate = &ref, k.station, k.tax, k.taxCode, k.rate
			}
			name := clip(l.Name, 200)
			if name == "" {
				name = "Item " + clip(l.ItemRef, 40)
			}
			// The line total wins when it is more than unit × quantity: it carries paid add-ons a provider may not have
			// folded into the unit price.
			unit := l.UnitPrice
			if l.Total > qty.Amount(unit, milli) {
				unit = (l.Total*1000 + milli/2) / milli
			}
			if _, err := tx.Exec(ctx, `INSERT INTO restaurant_order_lines (order_id, position, item_id, external_item_id, name, station,
				quantity_milli, unit_price, tax_rate_bps, note, tax_rate, tax_code) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
				id, i, itemID, clip(l.ItemRef, 100), name, station, milli, unit, tax, clip(l.Note, 500), rate, taxCode); err != nil {
				return err
			}
		}
		return s.recalc(ctx, tx, id)
	})
	return id, created, err
}

type OnlineStatusInput struct {
	Status string `json:"status"` // accepted | ready | dispatched | completed | cancelled
	Reason string `json:"reason"` // required to cancel; the customer sees it
}

// SetOnlineStatus moves an online order on: accept (sends the KOTs: the kitchen starts and ingredients are used),
// ready, dispatched (rider picked up), completed (paid on the platform), or cancel with a reason. The platform is
// told through the provider.
func (s *Service) SetOnlineStatus(ctx context.Context, userID, storeID, orderID string, in OnlineStatusInput) (Order, error) {
	if err := s.biz.RequireStore(ctx, userID, CanTakeOrders, storeID); err != nil {
		return Order{}, err
	}
	if !apperr.IsUUID(orderID) {
		return Order{}, apperr.ErrNotFound
	}
	if !staffStatuses[in.Status] {
		return Order{}, apperr.Invalidf("status", "accepted, ready, dispatched, completed or cancelled")
	}
	orderID = strings.ToLower(orderID)
	reason, err := cleanText("reason", in.Reason, 200)
	if err != nil {
		return Order{}, err
	}
	if in.Status == onlineCancelled && reason == "" {
		return Order{}, apperr.Invalidf("reason", "say why the order is cancelled (the customer sees it)")
	}
	if s.online == nil {
		return Order{}, apperr.Invalidf("status", "online ordering is off on this server")
	}
	err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		var current string
		var connID, externalID *string
		err := tx.QueryRow(ctx, `SELECT online_status, connection_id, external_id FROM restaurant_orders
			WHERE id = $1 AND store_id = $2 AND type = 'online' FOR UPDATE`, orderID, storeID).Scan(&current, &connID, &externalID)
		if errors.Is(err, pgx.ErrNoRows) {
			return apperr.ErrNotFound
		}
		if err != nil {
			return err
		}
		if in.Status == current {
			return nil // a double tap
		}
		allowed := false
		for _, n := range onlineNext[current] {
			allowed = allowed || n == in.Status
		}
		if !allowed {
			return &apperr.Conflict{Field: "status", Message: fmt.Sprintf("a %s order can't become %s", current, in.Status)}
		}
		if in.Status == onlineCancelled && current != onlinePlaced {
			// The kitchen may have started: a manager decides.
			if err := s.biz.RequireStore(ctx, userID, CanVoid, storeID); err != nil {
				return err
			}
		}
		if err := s.moveOnline(ctx, tx, storeID, orderID, current, in.Status, reason, userID); err != nil {
			return err
		}
		if connID == nil || externalID == nil {
			return nil // the connection was removed: nobody to tell
		}
		return s.online.EnqueueOrderStatus(ctx, tx, *connID, *externalID, in.Status, reason)
	})
	if err != nil {
		return Order{}, err
	}
	if in.Status == onlineAccepted || in.Status == onlineCancelled {
		s.stockChanged(ctx, storeID)
	}
	return s.order(ctx, s.pool, storeID, orderID)
}

// moveOnline applies an online status change to the order: KOTs on accept, payment on completion, cancellation.
func (s *Service) moveOnline(ctx context.Context, tx pgx.Tx, storeID, orderID, current, status, reason, userID string) error {
	switch status {
	case onlineAccepted:
		if _, err := s.sendKOTs(ctx, tx, storeID, orderID, userID, 0, nil); err != nil {
			return err
		}
	case onlineCompleted:
		// The customer paid what the platform charged (lines + charges − discount), else our total.
		var total int64
		if err := tx.QueryRow(ctx, `SELECT COALESCE(NULLIF(platform_total, 0), total) FROM restaurant_orders WHERE id = $1`, orderID).Scan(&total); err != nil {
			return err
		}
		if total > 0 {
			var by *string
			if userID != "" {
				by = &userID
			}
			if _, err := tx.Exec(ctx, `INSERT INTO restaurant_payments (order_id, method, amount, reference, created_by)
				VALUES ($1, 'online', $2, 'platform', $3)`, orderID, total, by); err != nil {
				return err
			}
			// Platform money never passes the till, but the shift's report lists it by method. A webhook (no user) or
			// staff without an open shift don't block completion.
			if userID != "" {
				err := s.biz.RecordPayment(ctx, tx, business.Payment{StoreID: storeID, UserID: userID, Kind: "sale", Method: "online",
					Amount: total, RefModule: ID, RefID: orderID, Note: "platform"})
				var conflict *apperr.Conflict
				if err != nil && !(errors.As(err, &conflict) && conflict.Field == "shift") {
					return err
				}
			}
		}
		if err := assignInvoice(ctx, tx, storeID, orderID); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `UPDATE restaurant_orders SET status = 'paid', paid = $2, closed_at = now() WHERE id = $1`, orderID, total); err != nil {
			return err
		}
		if err := s.earnOnlinePoints(ctx, tx, storeID, orderID, total, userID); err != nil {
			return err
		}
		// Anything still on the pass has gone with the rider.
		if _, err := tx.Exec(ctx, `UPDATE restaurant_kots SET status = 'served', updated_at = now() WHERE order_id = $1
			AND status IN ('new', 'preparing', 'ready')`, orderID); err != nil {
			return err
		}
	case onlineCancelled:
		if err := cancelOrder(ctx, tx, storeID, orderID, userID, reason); err != nil {
			return err
		}
	}
	_, err := tx.Exec(ctx, `UPDATE restaurant_orders SET online_status = $2, updated_at = now() WHERE id = $1`, orderID, status)
	return err
}

// ApplyStatus records a status change made on the provider's side (customer cancelled, rider picked up…). Orders
// only move forward; one the platform cancelled gives back ingredients of tickets the kitchen hadn't started.
func (s *Service) ApplyStatus(ctx context.Context, c online.Conn, e online.StatusEvent) error {
	if _, ok := onlineRank[e.Status]; !ok && e.Status != onlineCancelled {
		return nil
	}
	changed := false
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		var id, current string
		err := tx.QueryRow(ctx, `SELECT id, online_status FROM restaurant_orders WHERE connection_id = $1 AND external_id = $2 FOR UPDATE`,
			c.ID, e.ExternalID).Scan(&id, &current)
		if errors.Is(err, pgx.ErrNoRows) {
			slog.Warn("status for an unknown online order", "connection", c.ID, "order", e.ExternalID)
			return nil
		}
		if err != nil {
			return err
		}
		if current == onlineCancelled || current == onlineCompleted || current == e.Status {
			return nil
		}
		if e.Status != onlineCancelled && onlineRank[e.Status] <= onlineRank[current] {
			return nil
		}
		// The platform moved past steps we skip here (e.g. straight to completed): send the KOTs if they weren't.
		if e.Status != onlineCancelled && current == onlinePlaced {
			if err := s.moveOnline(ctx, tx, c.StoreID, id, current, onlineAccepted, "", ""); err != nil {
				return err
			}
		}
		changed = true
		return s.moveOnline(ctx, tx, c.StoreID, id, current, e.Status, clip(e.Message, 200), "")
	})
	if err == nil && changed {
		s.stockChanged(ctx, c.StoreID)
	}
	return err
}

func (s *Service) ApplyRider(ctx context.Context, c online.Conn, e online.RiderEvent) error {
	_, err := s.pool.Exec(ctx, `UPDATE restaurant_orders SET rider_status = $3,
		rider_name = CASE WHEN $4 = '' THEN rider_name ELSE $4 END, rider_phone = CASE WHEN $5 = '' THEN rider_phone ELSE $5 END,
		updated_at = now() WHERE connection_id = $1 AND external_id = $2`,
		c.ID, e.ExternalID, clip(e.Status, 60), clip(e.Name, 120), clip(e.Phone, 40))
	return err
}

// onlineKitchenReady: when every ticket of an accepted online order is ready (or served), the order is ready for
// pickup and the platform is told.
func (s *Service) onlineKitchenReady(ctx context.Context, storeID, orderID string) {
	if s.online == nil {
		return
	}
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		var current string
		var connID, externalID *string
		var waiting int
		err := tx.QueryRow(ctx, `SELECT online_status, connection_id, external_id,
			(SELECT count(*) FROM restaurant_kots k WHERE k.order_id = o.id AND k.status IN ('new', 'preparing'))
			FROM restaurant_orders o WHERE id = $1 AND store_id = $2 FOR UPDATE`, orderID, storeID).Scan(&current, &connID, &externalID, &waiting)
		if err != nil || current != onlineAccepted || waiting > 0 {
			return err
		}
		if _, err := tx.Exec(ctx, `UPDATE restaurant_orders SET online_status = 'ready', updated_at = now() WHERE id = $1`, orderID); err != nil {
			return err
		}
		if connID == nil || externalID == nil {
			return nil
		}
		return s.online.EnqueueOrderStatus(ctx, tx, *connID, *externalID, onlineReady, "")
	})
	if err != nil {
		slog.Warn("online order ready", "order", orderID, "err", err)
	}
}

// earnOnlinePoints gives loyalty points for a completed online order when the platform sent a phone number that
// matches exactly one of the business's customers (by its last 10 digits; masked or short numbers never match). The
// customer is kept as the order's loyalty customer, not as its buyer: the bill stays as the platform issued it.
func (s *Service) earnOnlinePoints(ctx context.Context, tx pgx.Tx, storeID, orderID string, spend int64, userID string) error {
	var bid, phone, code string
	var invoice *int64
	if err := tx.QueryRow(ctx, `SELECT o.business_id, o.customer_phone, st.code, o.invoice_no FROM restaurant_orders o
		JOIN stores st ON st.id = o.store_id WHERE o.id = $1`, orderID).Scan(&bid, &phone, &code, &invoice); err != nil {
		return err
	}
	digits := strings.Map(func(r rune) rune {
		if r >= '0' && r <= '9' {
			return r
		}
		return -1
	}, phone)
	if len(digits) < 8 || spend <= 0 || strings.Trim(digits, "0") == "" {
		return nil
	}
	if len(digits) > 10 {
		digits = digits[len(digits)-10:]
	}
	rows, err := tx.Query(ctx, `SELECT id FROM customers WHERE business_id = $1 AND NOT archived AND phone <> ''
		AND right(regexp_replace(phone, '\D', '', 'g'), 10) = $2 LIMIT 2`, bid, digits)
	if err != nil {
		return err
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil || len(ids) != 1 {
		return err
	}
	ref := ""
	if invoice != nil {
		ref = invoiceNo(code, *invoice)
	}
	earned, err := s.biz.EarnPoints(ctx, tx, bid, ids[0], spend, business.PointsEntry{StoreID: storeID, UserID: userID,
		RefModule: ID, RefID: orderID, RefNo: ref})
	if err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `UPDATE restaurant_orders SET loyalty_customer_id = $2, points_earned = $3 WHERE id = $1`, orderID, ids[0], earned)
	return err
}
