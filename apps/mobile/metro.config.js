// Metro config: the shared API client lives outside this project
// (../../packages/api-client) and is linked via a `file:` dependency, so Metro
// must watch that folder and be able to resolve it (and any of its imports)
// from here. We deliberately do NOT watch the whole monorepo root: the npm
// workspace there pins a different React for the desktop app.
const path = require("path");
const { getDefaultConfig } = require("expo/metro-config");

const projectRoot = __dirname;
const apiClientRoot = path.resolve(projectRoot, "../../packages/api-client");

const config = getDefaultConfig(projectRoot);

config.watchFolders = [...(config.watchFolders ?? []), apiClientRoot];
// Files under packages/api-client resolve their imports from this app's node_modules.
config.resolver.nodeModulesPaths = [path.resolve(projectRoot, "node_modules")];
config.resolver.extraNodeModules = {
  ...(config.resolver.extraNodeModules ?? {}),
  "@pos/api-client": apiClientRoot,
};

module.exports = config;
