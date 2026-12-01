import type { ClientOptions, Requester } from "./http";
import { makeRequester, qs } from "./http";
import { RestaurantClient } from "./restaurant";
import { RetailClient } from "./retail";
import type {
  AuthConfig,
  Business,
  Me,
  Member,
  ModuleId,
  ModuleInfo,
  Page,
  Plan,
  PlanInfo,
  StoreRole,
  Store,
} from "./types";

/**
 * The POS API. Core calls (account, businesses, locations, staff, plans, modules) are on the client itself; each
 * module's calls are on its own sub-client: `client.retail.createSale(…)`, `client.restaurant.sendKOT(…)`.
 */
export class PosClient {
  readonly request: Requester;
  readonly retail: RetailClient;
  readonly restaurant: RestaurantClient;

  constructor(opts: ClientOptions) {
    this.request = makeRequester(opts);
    this.retail = new RetailClient(this.request);
    this.restaurant = new RestaurantClient(this.request);
  }

  // Public
  authConfig = () => this.request<AuthConfig>("GET", "/public/auth-config");
  plans = () => this.request<PlanInfo[]>("GET", "/public/plans");
  /** The core (first, id "core") and every module the server offers, with their roles and limits. */
  modules = () => this.request<ModuleInfo[]>("GET", "/public/modules");

  // Me
  me = () => this.request<Me>("GET", "/me");

  // Businesses
  createBusiness = (b: {
    name: string;
    /** Default ["retail"]. A restaurant: ["restaurant"]; with a packaged-goods counter: ["restaurant", "retail"]. */
    modules?: ModuleId[];
    currency?: string;
    pricesIncludeTax?: boolean;
    storeName?: string;
    timezone?: string;
  }) => this.request<Business>("POST", "/businesses", b);
  business = (bid: string) => this.request<Business>("GET", `/businesses/${bid}`);
  updateBusiness = (bid: string, b: { name: string; pricesIncludeTax: boolean; receiptFooter: string }) =>
    this.request<Business>("PUT", `/businesses/${bid}`, b);
  /** Owners/admins. Turning a module off keeps its data; a business keeps at least one module. */
  enableModule = (bid: string, module: ModuleId) =>
    this.request<Business>("PUT", `/businesses/${bid}/modules/${module}`);
  disableModule = (bid: string, module: ModuleId) =>
    this.request<Business>("DELETE", `/businesses/${bid}/modules/${module}`);

  // Locations (stores / properties). Free plan: 1 ("stores").
  stores = (bid: string) => this.request<Store[]>("GET", `/businesses/${bid}/stores`);
  createStore = (bid: string, s: Partial<Pick<Store, "name" | "code" | "address" | "phone" | "timezone">>) =>
    this.request<Store>("POST", `/businesses/${bid}/stores`, s);
  store = (sid: string) => this.request<Store>("GET", `/stores/${sid}`);
  updateStore = (sid: string, s: Pick<Store, "name" | "code" | "address" | "phone" | "timezone">) =>
    this.request<Store>("PUT", `/stores/${sid}`, s);

  // Staff
  businessMembers = (bid: string) => this.request<Member[]>("GET", `/businesses/${bid}/members`);
  addBusinessMember = (bid: string, email: string, role: "admin") =>
    this.request<Member>("POST", `/businesses/${bid}/members`, { email, role });
  removeBusinessMember = (bid: string, uid: string) =>
    this.request<void>("DELETE", `/businesses/${bid}/members/${uid}`);
  storeMembers = (sid: string) => this.request<Member[]>("GET", `/stores/${sid}/members`);
  /** Adds a role (people can hold several). Module roles need that module on; "manager" needs an owner/admin. */
  addStoreMember = (sid: string, email: string, role: StoreRole) =>
    this.request<Member>("POST", `/stores/${sid}/members`, { email, role });
  /** Without role the person leaves the store; with it, only that role goes. */
  removeStoreMember = (sid: string, uid: string, role?: StoreRole) =>
    this.request<void>("DELETE", `/stores/${sid}/members/${uid}${qs({ role })}`);

  // Platform (operators of the hosted service)
  platformBusinesses = (q?: { q?: string; limit?: number; offset?: number }) =>
    this.request<Page<Business>>("GET", `/platform/businesses${qs(q)}`);
  setPlan = (bid: string, plan: Plan) => this.request<Business>("PUT", `/platform/businesses/${bid}/plan`, { plan });
}
