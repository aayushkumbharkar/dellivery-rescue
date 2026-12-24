/**
 * R4: tenant identity is explicit configuration, never derived from a TMS key.
 * Missing or invalid configuration is reported by NAME and never defaulted.
 */
import { describe, expect, it } from "vitest";
import { deploymentTenantId, evalTenantId, tenantConfigProblems } from "../../src/worker/config/tenants";

const base = { EVAL_API_ENABLED: "false" } as const;

describe("tenant configuration", () => {
  it("no TMS key and eval disabled: nothing is required", () => {
    expect(tenantConfigProblems({ ...base })).toEqual([]);
    expect(deploymentTenantId({ ...base })).toBeNull();
  });

  it("a TMS key without TMS_TENANT_ID is a problem; no tenant id is derived", () => {
    const env = { ...base, TMS_API_KEY: "sk_fake_key_0123456789" };
    expect(tenantConfigProblems(env)).toEqual(["TMS_TENANT_ID"]);
    expect(deploymentTenantId(env)).toBeNull();
  });

  it.each(["", " ", "a", "has space", "x".repeat(65), "../etc", "tenant;drop"])("invalid TMS_TENANT_ID %j is refused", (v) => {
    const env = { ...base, TMS_API_KEY: "sk_fake_key_0123456789", TMS_TENANT_ID: v };
    expect(tenantConfigProblems(env)).toContain("TMS_TENANT_ID");
    expect(deploymentTenantId(env)).toBeNull();
  });

  it("a valid TMS_TENANT_ID is used exactly as configured", () => {
    const env = { ...base, TMS_API_KEY: "sk_fake_key_0123456789", TMS_TENANT_ID: "dellivery_prod-01" };
    expect(tenantConfigProblems(env)).toEqual([]);
    expect(deploymentTenantId(env)).toBe("dellivery_prod-01");
  });

  it("the tenant id does not depend on the key (rotation keeps it)", () => {
    const a = deploymentTenantId({ ...base, TMS_API_KEY: "sk_fake_key_A_0123456789", TMS_TENANT_ID: "acme" });
    const b = deploymentTenantId({ ...base, TMS_API_KEY: "sk_fake_key_B_9876543210", TMS_TENANT_ID: "acme" });
    expect(a).toBe("acme");
    expect(b).toBe("acme");
  });

  it("the evaluator API needs its own EVAL_TENANT_ID", () => {
    expect(tenantConfigProblems({ EVAL_API_ENABLED: "true" })).toEqual(["EVAL_TENANT_ID"]);
    expect(evalTenantId({ EVAL_API_ENABLED: "true" })).toBeNull();
    const ok = { EVAL_API_ENABLED: "true", EVAL_TENANT_ID: "evaluator_1" };
    expect(tenantConfigProblems(ok)).toEqual([]);
    expect(evalTenantId(ok)).toBe("evaluator_1");
  });

  it("the evaluator tenant must differ from the production tenant", () => {
    const env = { EVAL_API_ENABLED: "true", EVAL_TENANT_ID: "same", TMS_API_KEY: "sk_fake_key_0123456789", TMS_TENANT_ID: "same" };
    expect(tenantConfigProblems(env)).toEqual(["EVAL_TENANT_ID"]);
    expect(evalTenantId(env)).toBeNull();
  });
});
