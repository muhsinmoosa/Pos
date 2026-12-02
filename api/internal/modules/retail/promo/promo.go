// Package promo works out which promotions a cart gets. It is pure: the sales service loads the promotions and the
// priced lines, and stores what Apply returns. Each line gets at most one promotion; when promotions compete for
// lines, the one giving the most off wins (greedily, biggest first).
package promo

import (
	"slices"
	"sort"
	"strings"
	"time"

	"github.com/muhsinmoosa/pos/api/internal/money"
	"github.com/muhsinmoosa/pos/api/internal/qty"
)

type Slab struct {
	MinQty     float64 `json:"minQty"`
	PercentBps int     `json:"percentBps"`
	Amount     int64   `json:"amount"` // off each unit
}

type BundleItem struct {
	ProductID string  `json:"productId"`
	Qty       float64 `json:"qty"`
}

// Params depend on the kind (see the retail_promotions migration).
type Params struct {
	BuyQty        int          `json:"buyQty,omitempty"`
	GetQty        int          `json:"getQty,omitempty"`
	GetPercentBps int          `json:"getPercentBps,omitempty"` // 10000 = free
	Slabs         []Slab       `json:"slabs,omitempty"`
	PercentBps    int          `json:"percentBps,omitempty"`
	Amount        int64        `json:"amount,omitempty"` // discount: off each unit
	Items         []BundleItem `json:"items,omitempty"`
	Price         int64        `json:"price,omitempty"` // bundle price
}

type Promotion struct {
	ID          string
	Name        string
	Kind        string // buy_x_get_y | slab | discount | bundle
	Params      Params
	ProductIDs  []string
	CategoryIDs []string
	StartsOn    *time.Time // dates, inclusive
	EndsOn      *time.Time
	Days        []int  // 0 Sunday … 6 Saturday; empty = every day
	StartTime   string // "HH:MM[:SS]"; empty = all day
	EndTime     string
	CouponCode  string
}

// Line is a priced cart line (before any discount).
type Line struct {
	ProductID  string
	CategoryID string
	Milli      int64
	UnitPrice  int64
	Gross      int64
}

// Applied is a promotion's discount on one line.
type Applied struct {
	ID     string `json:"id"`
	Name   string `json:"name"`
	Amount int64  `json:"amount"`
}

// Runs says whether a promotion is on at a local time with these coupons.
func (p Promotion) Runs(at time.Time, coupons []string) bool {
	day := time.Date(at.Year(), at.Month(), at.Day(), 0, 0, 0, 0, time.UTC)
	if p.StartsOn != nil && day.Before(*p.StartsOn) {
		return false
	}
	if p.EndsOn != nil && day.After(*p.EndsOn) {
		return false
	}
	if len(p.Days) > 0 && !slices.Contains(p.Days, int(at.Weekday())) {
		return false
	}
	clock := at.Format("15:04:05")
	if p.StartTime != "" && clock < pad(p.StartTime) {
		return false
	}
	if p.EndTime != "" && clock >= pad(p.EndTime) {
		return false
	}
	if p.CouponCode != "" {
		return slices.ContainsFunc(coupons, func(c string) bool { return strings.EqualFold(strings.TrimSpace(c), p.CouponCode) })
	}
	return true
}

func pad(t string) string {
	if len(t) == 5 {
		return t + ":00"
	}
	return t
}

func (p Promotion) matches(l Line) bool {
	if len(p.ProductIDs) == 0 && len(p.CategoryIDs) == 0 {
		return true
	}
	return slices.Contains(p.ProductIDs, l.ProductID) || (l.CategoryID != "" && slices.Contains(p.CategoryIDs, l.CategoryID))
}

// offer is what one promotion would take off each line.
func (p Promotion) offer(lines []Line) []int64 {
	out := make([]int64, len(lines))
	var idx []int
	var total int64
	for i, l := range lines {
		if p.Kind != "bundle" && p.matches(l) {
			idx = append(idx, i)
			total += l.Milli
		}
	}
	perUnit := func(i int, bps int, amount int64) int64 {
		l := lines[i]
		if bps > 0 {
			return money.DivRound(l.Gross*int64(bps), 10000)
		}
		return qty.Amount(amount, l.Milli)
	}
	switch p.Kind {
	case "discount":
		for _, i := range idx {
			out[i] = perUnit(i, p.Params.PercentBps, p.Params.Amount)
		}
	case "slab":
		var best *Slab
		for k := range p.Params.Slabs {
			s := &p.Params.Slabs[k]
			min, ok := qty.ToMilli(s.MinQty)
			if ok && total >= min && (best == nil || s.MinQty > best.MinQty) {
				best = s
			}
		}
		if best != nil {
			for _, i := range idx {
				out[i] = perUnit(i, best.PercentBps, best.Amount)
			}
		}
	case "buy_x_get_y":
		set := int64(p.Params.BuyQty + p.Params.GetQty)
		if p.Params.BuyQty <= 0 || p.Params.GetQty <= 0 {
			break
		}
		free := (total / 1000 / set) * int64(p.Params.GetQty) * 1000 // whole units
		bps := p.Params.GetPercentBps
		if bps <= 0 || bps > 10000 {
			bps = 10000
		}
		// The cheapest units go free.
		sort.SliceStable(idx, func(a, b int) bool { return lines[idx[a]].UnitPrice < lines[idx[b]].UnitPrice })
		for _, i := range idx {
			if free == 0 {
				break
			}
			n := min(free, lines[i].Milli)
			free -= n
			out[i] = money.DivRound(qty.Amount(lines[i].UnitPrice, n)*int64(bps), 10000)
		}
	case "bundle":
		if len(p.Params.Items) == 0 {
			break
		}
		have := map[string]int64{}
		for _, l := range lines {
			have[l.ProductID] += l.Milli
		}
		sets := int64(-1)
		for _, it := range p.Params.Items {
			need, ok := qty.ToMilli(it.Qty)
			if !ok || need <= 0 {
				return out
			}
			n := have[it.ProductID] / need
			if sets < 0 || n < sets {
				sets = n
			}
		}
		if sets <= 0 {
			break
		}
		// Normal value of the bundled units, line by line (first lines first).
		value := make([]int64, len(lines))
		var normal int64
		for _, it := range p.Params.Items {
			need, _ := qty.ToMilli(it.Qty)
			left := need * sets
			for i, l := range lines {
				if l.ProductID != it.ProductID || left == 0 {
					continue
				}
				n := min(left, l.Milli-usedMilli(value[i], l))
				left -= n
				v := qty.Amount(l.UnitPrice, n)
				value[i] += v
				normal += v
			}
		}
		off := normal - p.Params.Price*sets
		if off <= 0 || normal == 0 {
			break
		}
		var cum, done int64
		for i := range lines {
			if value[i] == 0 {
				continue
			}
			cum += value[i]
			share := money.DivRound(off*cum, normal) - done
			done += share
			out[i] = share
		}
	}
	for i := range out {
		out[i] = max(0, min(out[i], lines[i].Gross))
	}
	return out
}

// usedMilli is how much of a line a bundle already counted (value back to quantity, for products listed twice).
func usedMilli(value int64, l Line) int64 {
	if l.UnitPrice == 0 {
		return 0
	}
	return value * 1000 / l.UnitPrice
}

// Apply picks the promotions for a cart: for each line, nil or the one promotion applied.
func Apply(lines []Line, promos []Promotion, at time.Time, coupons []string) []*Applied {
	type cand struct {
		p     Promotion
		off   []int64
		total int64
	}
	var cands []cand
	for _, p := range promos {
		if !p.Runs(at, coupons) {
			continue
		}
		off := p.offer(lines)
		var t int64
		for _, v := range off {
			t += v
		}
		if t > 0 {
			cands = append(cands, cand{p, off, t})
		}
	}
	sort.SliceStable(cands, func(a, b int) bool { return cands[a].total > cands[b].total })
	out := make([]*Applied, len(lines))
	for _, c := range cands {
		clash := false
		for i, v := range c.off {
			clash = clash || (v > 0 && out[i] != nil)
		}
		if clash {
			continue
		}
		for i, v := range c.off {
			if v > 0 {
				out[i] = &Applied{ID: c.p.ID, Name: c.p.Name, Amount: v}
			}
		}
	}
	return out
}
