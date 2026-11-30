package authz

import (
	"context"
	"strings"
	"sync"
)

// Memory is an in-process Authorizer that evaluates the same rules as model.fga. It is for tests and for
// running the API without OpenFGA (OPENFGA_API_URL=memory, development only). Keep it in step with model.fga;
// model.fga.yaml is the reference.
type Memory struct {
	mu     sync.RWMutex
	tuples map[Tuple]bool
}

func NewMemory() *Memory { return &Memory{tuples: map[Tuple]bool{}} }

func (m *Memory) Apply(_ context.Context, writes, deletes []Tuple) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, t := range writes {
		m.tuples[t] = true
	}
	for _, t := range deletes {
		delete(m.tuples, t)
	}
	return nil
}

func (m *Memory) has(user, rel, object string) bool { return m.tuples[Tuple{user, rel, object}] }

// parents returns the users of tuples (*, rel, object), e.g. the business of a store.
func (m *Memory) parents(rel, object string) []string {
	var out []string
	for t := range m.tuples {
		if t.Relation == rel && t.Object == object {
			out = append(out, t.User)
		}
	}
	return out
}

func (m *Memory) Check(_ context.Context, user, relation, object string) (bool, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.check(user, relation, object), nil
}

func (m *Memory) check(user, rel, object string) bool {
	typ, _, _ := strings.Cut(object, ":")
	any := func(rels ...string) bool {
		for _, r := range rels {
			if m.check(user, r, object) {
				return true
			}
		}
		return false
	}
	from := func(parentRel, rel string) bool {
		for _, p := range m.parents(parentRel, object) {
			if m.check(user, rel, p) {
				return true
			}
		}
		return false
	}
	switch typ {
	case "platform":
		switch rel {
		case "admin", "support":
			return m.has(user, rel, object)
		case "can_manage_plans":
			return any("admin")
		case "can_view_businesses":
			return any("admin", "support")
		}
	case "business":
		switch rel {
		case "owner", "admin":
			return m.has(user, rel, object)
		case "can_manage_billing":
			return any("owner") || from("platform", "admin")
		case "can_manage_business", "can_manage_staff", "can_manage_stores", "can_manage_catalog":
			return any("owner", "admin")
		case "can_view":
			return any("owner", "admin") || from("platform", "support") || from("platform", "admin")
		}
	case "store":
		switch rel {
		case "manager", "cashier":
			return m.has(user, rel, object)
		case "can_manage_store":
			return from("business", "can_manage_stores")
		case "can_manage_staff":
			return any("manager") || from("business", "can_manage_staff")
		case "can_manage_inventory":
			return any("manager") || from("business", "can_manage_catalog")
		case "can_refund", "can_sell":
			base := any("manager") || from("business", "owner") || from("business", "admin")
			if rel == "can_sell" {
				return base || any("cashier")
			}
			return base
		case "can_view_reports":
			return any("manager") || from("business", "owner") || from("business", "admin") || from("business", "can_view")
		case "can_view":
			return any("can_sell", "can_view_reports")
		}
	}
	return false
}
