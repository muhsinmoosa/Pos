package authz

import (
	"encoding/json"
	"strings"
	"testing"

	fgaSdk "github.com/openfga/go-sdk"
	"github.com/openfga/language/pkg/go/transformer"
)

// What Open sends to OpenFGA must carry every rewrite: decode it the way the SDK does and turn it back into DSL.
func TestModelJSONKeepsRewrites(t *testing.T) {
	m, err := BuildModel()
	if err != nil {
		t.Fatal(err)
	}
	raw, err := modelJSON(m)
	if err != nil {
		t.Fatal(err)
	}
	var req fgaSdk.WriteAuthorizationModelRequest
	if err := json.Unmarshal([]byte(raw), &req); err != nil {
		t.Fatal(err)
	}
	if req.SchemaVersion != "1.2" || len(req.TypeDefinitions) < 4 {
		t.Fatalf("schema %q, %d types", req.SchemaVersion, len(req.TypeDefinitions))
	}
	sdkJSON, _ := json.Marshal(req)
	dsl, err := transformer.TransformJSONStringToDSL(string(sdkJSON))
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"define can_manage_billing: owner or admin from platform", "define can_view: member or manager or can_view from business"} {
		if !strings.Contains(*dsl, want) {
			t.Errorf("model sent to OpenFGA lost %q:\n%s", want, *dsl)
		}
	}
}
