import { describe, expect, it } from "vitest";
import { parseConnectionDeepLink, parseConnectionDeepLinkUpdate, parseServiceConnectionUrl } from "../connectionDeepLink";

describe("MilierX connection links", () => {
  it("opens the same connection fields as an explicitly imported legacy DBX link", () => {
    const query = "type=postgres&host=db.example.test&port=15432&user=app&database=orders&ssl=true";
    const draft = parseConnectionDeepLink(`milierx://connection/new?${query}`);
    expect(draft).toMatchObject({ dbType: "postgres", host: "db.example.test", port: 15432, username: "app", database: "orders", ssl: true });
    expect(draft).toEqual(parseConnectionDeepLink(`dbx://connection/new?${query}`));
  });

  it("preserves explicit update fields without applying connection defaults", () => {
    const query = "id=saved-connection&password=%20token%2B%20&ssl=false";
    expect(parseConnectionDeepLinkUpdate(`milierx://connection/new?${query}`)).toEqual({
      connectionId: "saved-connection",
      patch: { password: " token+ ", ssl: false },
    });
    expect(parseConnectionDeepLinkUpdate(`milierx://connection/new?${query}`)).toEqual(parseConnectionDeepLinkUpdate(`dbx://connection/new?${query}`));
    expect(() => parseConnectionDeepLink(`milierx://connection/new?${query}`)).toThrow(/cannot create/);
    expect(() => parseConnectionDeepLinkUpdate("milierx://connection/new?id=saved-connection&port=0")).toThrow(/port/);
  });

  it("rejects lookalike schemes and routes", () => {
    expect(parseConnectionDeepLink("milierx-other://connection/new?type=postgres")).toBeNull();
    expect(parseConnectionDeepLink("milierx://connection/newer?type=postgres")).toBeNull();
    expect(parseConnectionDeepLinkUpdate("milierx-other://connection/new?id=saved-connection")).toBeNull();
  });

  it("keeps direct service URLs working through the MilierX connection route", () => {
    expect(parseServiceConnectionUrl("consul://consul.example.test:8500")).toMatchObject({
      host: "consul.example.test",
      serviceConfig: { kind: "consul", serverAddr: "http://consul.example.test:8500" },
    });
  });
});
