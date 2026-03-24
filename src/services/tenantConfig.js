// src/services/tenantConfig.js
// ─────────────────────────────────────────────────────────────
//  Tenant configuration registry.
//  Adding a new client = create config file + register here.
// ─────────────────────────────────────────────────────────────

const configs = {
  'finserve-lending': require('../configs/finserve-lending'),
  // Future clients — add here, zero code changes elsewhere:
 
};

function getTenantConfig(tenantId) {
  const config = configs[tenantId];
  if (!config) {
    throw new Error(`Unknown tenant: "${tenantId}". Available: ${Object.keys(configs).join(', ')}`);
  }
  return config;
}

function listTenants() {
  return Object.keys(configs).map(id => ({
    tenant_id: id,
    company_name: configs[id].company_name,
    sector: configs[id].sector,
  }));
}

module.exports = { getTenantConfig, listTenants };
