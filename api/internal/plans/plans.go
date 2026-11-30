// Package plans defines what each subscription plan allows.
//
// Free: one store and up to 100 active products at a time (inactive and archived products don't count), for a
// small grocery. Pro: any number of stores and products, for supermarket and hypermarket chains.
package plans

type ID string

const (
	Free ID = "free"
	Pro  ID = "pro"
)

// Plan is shown to apps as is. A nil limit means unlimited.
type Plan struct {
	ID                ID     `json:"id"`
	Name              string `json:"name"`
	MaxStores         *int   `json:"maxStores"`
	MaxActiveProducts *int   `json:"maxActiveProducts"`
}

func ptr(n int) *int { return &n }

var all = []Plan{
	{ID: Free, Name: "Free", MaxStores: ptr(1), MaxActiveProducts: ptr(100)},
	{ID: Pro, Name: "Pro", MaxStores: nil, MaxActiveProducts: nil},
}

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
