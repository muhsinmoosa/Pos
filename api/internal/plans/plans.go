// Package plans names the subscription plans. What each plan allows is declared next to the thing it limits: the
// core's in module.CoreLimits ("stores"), each module's in its Info().Limits ("retail.active_products",
// "restaurant.menu_items"…). module.Registry puts them together.
package plans

type ID string

const (
	Free ID = "free"
	Pro  ID = "pro"
)

type Plan struct {
	ID   ID
	Name string
}

var all = []Plan{{ID: Free, Name: "Free"}, {ID: Pro, Name: "Pro"}}

func All() []Plan { return all }

// Get returns the plan, or Free for an unknown ID.
func Get(id string) Plan {
	for _, p := range all {
		if string(p.ID) == id {
			return p
		}
	}
	return all[0]
}

func Valid(id string) bool {
	for _, p := range all {
		if string(p.ID) == id {
			return true
		}
	}
	return false
}

// Ptr is for writing limits: plans.Ptr(100).
func Ptr(n int) *int { return &n }
