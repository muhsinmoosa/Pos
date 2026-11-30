package authz

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"

	openfgav1 "github.com/openfga/api/proto/openfga/v1"
	fgaSdk "github.com/openfga/go-sdk"
	"github.com/openfga/go-sdk/client"
	"github.com/openfga/language/pkg/go/transformer"
)

// OpenFGA is the production Authorizer.
type OpenFGA struct {
	client *client.OpenFgaClient
}

// Open connects to OpenFGA. With an empty storeID it finds or creates the store named storeName; with an empty
// modelID it uploads the model (core + modules, see BuildModel) whenever it differs from the latest one (dev
// convenience; in production set OPENFGA_STORE_ID and OPENFGA_MODEL_ID).
func Open(ctx context.Context, apiURL, storeName, storeID, modelID string, model *openfgav1.AuthorizationModel) (*OpenFGA, error) {
	c, err := client.NewSdkClient(&client.ClientConfiguration{ApiUrl: apiURL, StoreId: storeID, AuthorizationModelId: modelID})
	if err != nil {
		return nil, err
	}
	f := &OpenFGA{client: c}
	if storeID == "" {
		if err := f.ensureStore(ctx, storeName); err != nil {
			return nil, err
		}
	}
	if modelID == "" {
		if err := f.ensureModel(ctx, model); err != nil {
			return nil, err
		}
	}
	return f, nil
}

func (f *OpenFGA) ensureStore(ctx context.Context, name string) error {
	stores, err := f.client.ListStores(ctx).Execute()
	if err != nil {
		return fmt.Errorf("openfga list stores: %w", err)
	}
	for _, s := range stores.GetStores() {
		if s.GetName() == name {
			return f.client.SetStoreId(s.GetId())
		}
	}
	created, err := f.client.CreateStore(ctx).Body(client.ClientCreateStoreRequest{Name: name}).Execute()
	if err != nil {
		return fmt.Errorf("openfga create store: %w", err)
	}
	slog.Info("openfga store created", "id", created.GetId())
	return f.client.SetStoreId(created.GetId())
}

func (f *OpenFGA) ensureModel(ctx context.Context, model *openfgav1.AuthorizationModel) error {
	wantJSON, err := modelJSON(model)
	if err != nil {
		return fmt.Errorf("openfga model: %w", err)
	}
	want, err := transformer.TransformJSONStringToDSL(wantJSON)
	if err != nil {
		return err
	}
	latest, err := f.client.ReadLatestAuthorizationModel(ctx).Execute()
	if err == nil && latest.AuthorizationModel != nil {
		raw, _ := json.Marshal(latest.AuthorizationModel)
		if have, err := transformer.TransformJSONStringToDSL(string(raw)); err == nil && *have == *want {
			return f.client.SetAuthorizationModelId(latest.AuthorizationModel.GetId())
		}
	}
	var body fgaSdk.WriteAuthorizationModelRequest
	if err := json.Unmarshal([]byte(wantJSON), &body); err != nil {
		return err
	}
	written, err := f.client.WriteAuthorizationModel(ctx).Body(body).Execute()
	if err != nil {
		return fmt.Errorf("openfga write model: %w", err)
	}
	slog.Info("openfga model written", "id", written.GetAuthorizationModelId())
	return f.client.SetAuthorizationModelId(written.GetAuthorizationModelId())
}

func (f *OpenFGA) Check(ctx context.Context, user, relation, object string) (bool, error) {
	res, err := f.client.Check(ctx).Body(client.ClientCheckRequest{User: user, Relation: relation, Object: object}).Execute()
	if err != nil {
		return false, err
	}
	return res.GetAllowed(), nil
}

// Apply writes and deletes tuples in one OpenFGA transaction. Repeats are harmless (duplicates and missing
// deletes are ignored), so the outbox can retry safely.
func (f *OpenFGA) Apply(ctx context.Context, writes, deletes []Tuple) error {
	body := client.ClientWriteRequest{}
	for _, t := range writes {
		body.Writes = append(body.Writes, client.ClientTupleKey{User: t.User, Relation: t.Relation, Object: t.Object})
	}
	for _, t := range deletes {
		body.Deletes = append(body.Deletes, client.ClientTupleKeyWithoutCondition{User: t.User, Relation: t.Relation, Object: t.Object})
	}
	_, err := f.client.Write(ctx).Body(body).Options(client.ClientWriteOptions{
		Conflict: client.ClientWriteConflictOptions{
			OnDuplicateWrites: client.CLIENT_WRITE_REQUEST_ON_DUPLICATE_WRITES_IGNORE,
			OnMissingDeletes:  client.CLIENT_WRITE_REQUEST_ON_MISSING_DELETES_IGNORE,
		},
	}).Execute()
	return err
}
