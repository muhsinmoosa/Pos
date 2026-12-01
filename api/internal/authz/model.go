package authz

import (
	_ "embed"
	"fmt"

	openfgav1 "github.com/openfga/api/proto/openfga/v1"
	"github.com/openfga/language/pkg/go/transformer"
	"google.golang.org/protobuf/encoding/protojson"
)

//go:embed core.fga
var coreFGA string

// ModelFile is one OpenFGA module file (the core's or a module's).
type ModelFile struct {
	Name     string // e.g. "restaurant.fga"
	Contents string
}

// CoreFile is the core's module file.
func CoreFile() ModelFile { return ModelFile{Name: "core.fga", Contents: coreFGA} }

// BuildModel combines the core and the modules' files into one authorization model (schema 1.2, modular).
func BuildModel(files ...ModelFile) (*openfgav1.AuthorizationModel, error) {
	all := append([]ModelFile{CoreFile()}, files...)
	mods := make([]transformer.ModuleFile, 0, len(all))
	for _, f := range all {
		mods = append(mods, transformer.ModuleFile{Name: f.Name, Contents: f.Contents})
	}
	m, err := transformer.TransformModuleFilesToModel(mods, "1.2")
	if err != nil {
		return nil, fmt.Errorf("openfga model: %w", err)
	}
	return m, nil
}

// modelJSON is the model in the OpenFGA API's JSON form. The proto declares the API's JSON names (type_definitions,
// computedUserset, tupleToUserset…), which protojson uses by default; proto field names would drop the rewrites.
func modelJSON(m *openfgav1.AuthorizationModel) (string, error) {
	raw, err := protojson.Marshal(m)
	return string(raw), err
}
