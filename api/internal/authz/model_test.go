package authz

import (
	"context"
	"os"
	"testing"

	"github.com/openfga/language/pkg/go/transformer"
	"gopkg.in/yaml.v3"
)

// The embedded model must parse, and Memory (used in tests) must agree with every assertion in model.fga.yaml,
// the same file `fga model test` runs against the real OpenFGA.
func TestModelAndMemoryAgree(t *testing.T) {
	if _, err := transformer.TransformDSLToJSON(modelDSL); err != nil {
		t.Fatalf("model.fga: %v", err)
	}
	raw, err := os.ReadFile("model.fga.yaml")
	if err != nil {
		t.Fatal(err)
	}
	var spec struct {
		Tuples []struct{ User, Relation, Object string }
		Tests  []struct {
			Name  string
			Check []struct {
				User, Object string
				Assertions   map[string]bool
			}
		}
	}
	if err := yaml.Unmarshal(raw, &spec); err != nil {
		t.Fatal(err)
	}
	m := NewMemory()
	for _, tu := range spec.Tuples {
		_ = m.Apply(context.Background(), []Tuple{{tu.User, tu.Relation, tu.Object}}, nil)
	}
	n := 0
	for _, tc := range spec.Tests {
		for _, c := range tc.Check {
			for rel, want := range c.Assertions {
				got, _ := m.Check(context.Background(), c.User, rel, c.Object)
				if got != want {
					t.Errorf("%s: %s %s %s = %v, want %v", tc.Name, c.User, rel, c.Object, got, want)
				}
				n++
			}
		}
	}
	if n < 30 {
		t.Fatalf("only %d assertions ran", n)
	}
}
