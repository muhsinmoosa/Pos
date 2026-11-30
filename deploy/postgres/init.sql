-- One Postgres for local development; each service gets its own database.
-- "pos" itself is created by POSTGRES_USER=pos.
CREATE DATABASE kratos;
CREATE DATABASE hydra;
CREATE DATABASE openfga;
CREATE DATABASE pos_test;
