package modules

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	"gopkg.in/yaml.v3"

	"github.com/muhsinmoosa/pos/api/internal/authz"
	"github.com/muhsinmoosa/pos/api/internal/module"
)

// Every module's model tests (and the core's) pass against the combined model, evaluated by authz.Memory — the
// same files `fga model test` runs against a real OpenFGA (see fga.mod).
func TestModelTests(t *testing.T) {
	mods := Available(Settings{})
	files, err := Model(mods)
	if err != nil {
		t.Fatal(err)
	}
	model, err := authz.BuildModel(files...)
	if err != nil {
		t.Fatal(err)
	}
	tests := []string{"../authz/core.fga.yaml"}
	for _, m := range mods {
		if m.FGA() != "" {
			tests = append(tests, filepath.Join(m.Info().ID, m.Info().ID+".fga.yaml"))
		}
	}
	for _, path := range tests {
		t.Run(filepath.Base(path), func(t *testing.T) {
			raw, err := os.ReadFile(path)
			if err != nil {
				t.Fatalf("each module with an FGA file needs model tests: %v", err)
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
			mem := authz.NewMemory(model)
			for _, tu := range spec.Tuples {
				_ = mem.Apply(context.Background(), []authz.Tuple{{User: tu.User, Relation: tu.Relation, Object: tu.Object}}, nil)
			}
			n := 0
			for _, tc := range spec.Tests {
				for _, c := range tc.Check {
					for rel, want := range c.Assertions {
						got, err := mem.Check(context.Background(), c.User, rel, c.Object)
						if err != nil || got != want {
							t.Errorf("%s: %s %s %s = %v (%v), want %v", tc.Name, c.User, rel, c.Object, got, err, want)
						}
						n++
					}
				}
			}
			if n == 0 {
				t.Fatal("no assertions")
			}
		})
	}
}

// Each module's store roles must exist as relations on store in its FGA file.
func TestRolesAreRelations(t *testing.T) {
	mods := Available(Settings{})
	files, _ := Model(mods)
	model, err := authz.BuildModel(files...)
	if err != nil {
		t.Fatal(err)
	}
	mem := authz.NewMemory(model)
	roles := append([]module.Role{}, module.CoreRoles...)
	for _, m := range mods {
		roles = append(roles, m.Info().Roles...)
	}
	for _, r := range roles {
		if _, err := mem.Check(context.Background(), "user:x", r.ID, "store:s"); err != nil {
			t.Errorf("role %q: %v", r.ID, err)
		}
	}
}

func TestRegistryRejectsClashes(t *testing.T) {
	a, b := Available(Settings{})[0], Available(Settings{})[0]
	if _, err := Registry([]Wirable{a, b}); err == nil {
		t.Fatal("duplicate module accepted")
	}
	if _, err := Select([]string{"nope"}, Settings{}); err == nil {
		t.Fatal("unknown module accepted")
	}
}
