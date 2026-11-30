package authz

import (
	"context"
	"fmt"
	"strings"
	"sync"

	openfgav1 "github.com/openfga/api/proto/openfga/v1"
)

// Memory is an in-process Authorizer that evaluates an OpenFGA model (the same one BuildModel gives OpenFGA):
// direct relations, computed usersets, tuple-to-userset ("x from y"), union, intersection and exclusion. No
// conditions or wildcards. For tests and for trying the API without an OpenFGA server; never in production.
type Memory struct {
	mu     sync.RWMutex
	types  map[string]map[string]*openfgav1.Userset
	tuples map[Tuple]bool
}

func NewMemory(m *openfgav1.AuthorizationModel) *Memory {
	mem := &Memory{types: map[string]map[string]*openfgav1.Userset{}, tuples: map[Tuple]bool{}}
	for _, td := range m.GetTypeDefinitions() {
		mem.types[td.GetType()] = td.GetRelations()
	}
	return mem
}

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

func (m *Memory) Check(_ context.Context, user, relation, object string) (bool, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	typ, _, _ := strings.Cut(object, ":")
	if _, ok := m.types[typ][relation]; !ok {
		return false, fmt.Errorf("relation %s#%s not in the model", typ, relation)
	}
	return m.check(user, relation, object, 0), nil
}

func (m *Memory) check(user, relation, object string, depth int) bool {
	if depth > 25 {
		return false
	}
	typ, _, _ := strings.Cut(object, ":")
	us, ok := m.types[typ][relation]
	if !ok {
		return false
	}
	return m.eval(user, relation, object, us, depth+1)
}

func (m *Memory) eval(user, relation, object string, us *openfgav1.Userset, depth int) bool {
	switch v := us.GetUserset().(type) {
	case *openfgav1.Userset_This:
		if m.tuples[Tuple{user, relation, object}] {
			return true
		}
		// Usersets as subjects (e.g. business:acme#owner) are not used by our models.
		return false
	case *openfgav1.Userset_ComputedUserset:
		return m.check(user, v.ComputedUserset.GetRelation(), object, depth)
	case *openfgav1.Userset_TupleToUserset:
		via := v.TupleToUserset.GetTupleset().GetRelation()
		target := v.TupleToUserset.GetComputedUserset().GetRelation()
		for t := range m.tuples {
			if t.Relation == via && t.Object == object && m.check(user, target, t.User, depth) {
				return true
			}
		}
		return false
	case *openfgav1.Userset_Union:
		for _, child := range v.Union.GetChild() {
			if m.eval(user, relation, object, child, depth) {
				return true
			}
		}
		return false
	case *openfgav1.Userset_Intersection:
		for _, child := range v.Intersection.GetChild() {
			if !m.eval(user, relation, object, child, depth) {
				return false
			}
		}
		return len(v.Intersection.GetChild()) > 0
	case *openfgav1.Userset_Difference:
		return m.eval(user, relation, object, v.Difference.GetBase(), depth) &&
			!m.eval(user, relation, object, v.Difference.GetSubtract(), depth)
	}
	return false
}
