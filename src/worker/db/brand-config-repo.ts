/** Active brand configuration (brand_configs). Invalid or absent config falls back to the validated default. */
import { DEFAULT_BRAND_CONFIG, loadBrandConfig, type BrandConfig } from "../../shared/contracts/brand";

export async function loadActiveBrandConfig(db: D1Database, tenantId: string, brandId: string): Promise<BrandConfig> {
  const row = await db
    .prepare("SELECT config_json FROM brand_configs WHERE tenant_id = ? AND brand_id = ? AND is_active = 1")
    .bind(tenantId, brandId)
    .first<{ config_json: string }>();
  if (!row) return DEFAULT_BRAND_CONFIG;
  try {
    return loadBrandConfig(JSON.parse(row.config_json)).config;
  } catch {
    return DEFAULT_BRAND_CONFIG;
  }
}

/** Activates a new version of a brand's config (operator/admin path and tests). */
export async function putBrandConfig(db: D1Database, tenantId: string, brandId: string, config: Partial<BrandConfig>, now: number): Promise<void> {
  const v = await db.prepare("SELECT COALESCE(MAX(version), 0) + 1 AS v FROM brand_configs WHERE tenant_id = ? AND brand_id = ?").bind(tenantId, brandId).first<{ v: number }>();
  const version = v?.v ?? 1;
  await db.batch([
    db.prepare("UPDATE brand_configs SET is_active = 0 WHERE tenant_id = ? AND brand_id = ? AND is_active = 1").bind(tenantId, brandId),
    db
      .prepare("INSERT INTO brand_configs (id, tenant_id, brand_id, version, config_json, is_active, created_at) VALUES (?, ?, ?, ?, ?, 1, ?)")
      .bind(`bcfg_${crypto.randomUUID().replaceAll("-", "")}`, tenantId, brandId, version, JSON.stringify(config), now),
  ]);
}
