# The OpenFGA model is modular: the core plus one file per module. The API builds the same model from the files
# embedded in each package (authz.BuildModel). For the CLI: fga model test --tests internal/modules/restaurant/restaurant.fga.yaml
schema: '1.2'
contents:
  - internal/authz/core.fga
  - internal/modules/retail/retail.fga
  - internal/modules/restaurant/restaurant.fga
