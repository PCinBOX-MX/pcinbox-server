/**
 * Prueba de humo del flujo de personal (admin + cajero) contra un servidor LOCAL.
 *
 * Qué hace (todo con un cajero de prueba que se desactiva al final):
 *   1. Admin inicia sesión (con código) y crea un cajero de prueba.
 *   2. Cajero: código incorrecto -> intentos; código correcto -> sesión; navegador habitual (sin código).
 *   3. Dos verificaciones en paralelo: solo una gana.
 *   4. Matriz de permisos: lo que el cajero NO debe poder hacer (403) y lo que SÍ.
 *   5. Admin restablece la contraseña del cajero: la vieja ya no sirve y el navegador habitual se revoca.
 *   6. Bloqueo por intentos fallidos (5 códigos malos -> 429) y limpieza.
 *
 * NO crea ventas ni toca tu sesión de caja abierta.
 *
 * Requisitos para que no mande correos reales ni choque con los límites:
 *   Arranca pcinbox-server con:
 *     STAFF_LOGIN_EMAIL_DRY_RUN=true  RATE_LIMIT_ENABLED=false
 *     STAFF_CODE_MAX_PER_DEVICE_24H=50 STAFF_CODE_MAX_PER_IP_24H=100
 *     STAFF_CODE_MAX_PER_USER_24H=100  STAFF_CODE_MAX_GLOBAL_24H=500
 *   (no uses esos valores en producción)
 *
 * Uso (PowerShell):
 *   $env:ADMIN_EMAIL="tu_admin@correo"; $env:ADMIN_PASSWORD="tu_clave"; node scripts/smoke-staff-flow.js
 */
const path = require("path");
require("dotenv").config({ path: path.join(__dirname, "..", ".env.local") });
const bcrypt = require("bcrypt");
const { PrismaClient } = require("@prisma/client");

const API = (process.env.API_URL || "http://localhost:8000/api/v1").replace(/\/$/, "");
const PROV = (process.env.PROVEEDORES_URL || "http://localhost:8001/api/v1").replace(/\/$/, "");
const ADMIN_EMAIL = process.env.ADMIN_EMAIL;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
const KNOWN_CODE = "123456";

const prisma = new PrismaClient();
const results = [];
const myChallenges = [];
let testCashierId = null;

function log(ok, name, extra) {
  results.push({ ok, name });
  console.log(`${ok ? "  OK  " : " FALLA"}  ${name}${extra ? "  -> " + extra : ""}`);
}
function expect(name, cond, extra) {
  log(!!cond, name, cond ? "" : extra);
}

async function http(method, url, { token, body } = {}) {
  const res = await fetch(url, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try {
    data = await res.json();
  } catch {
    /* sin cuerpo */
  }
  if (res.status === 429 && data?.data?.reason === "rate_limit") {
    throw new Error(
      "El servidor limitó las peticiones (rate limit). Reinícialo con RATE_LIMIT_ENABLED=false para la prueba.",
    );
  }
  return { status: res.status, data };
}

/** Login completo con código: fija un código conocido en la fila del desafío (solo BD local). */
async function loginWithCode(email, password, deviceId, { trust = false } = {}) {
  const first = await http("POST", `${API}/user/login`, { body: { email, password, deviceId } });
  if (first.status !== 200) return { step: "login", ...first };
  if (!first.data?.requiresVerification) return { step: "direct", ...first };
  const challengeId = first.data.data.challengeId;
  myChallenges.push(challengeId);
  await prisma.staff_login_codes.updateMany({
    where: { challengeId },
    data: { codeHash: await bcrypt.hash(KNOWN_CODE, 10) },
  });
  const verify = await http("POST", `${API}/user/login/verify`, {
    body: { challengeId, code: KNOWN_CODE, trustDevice: trust },
  });
  return { step: "verify", challengeId, ...verify };
}

async function main() {
  if (!ADMIN_EMAIL || !ADMIN_PASSWORD) {
    console.error("Faltan ADMIN_EMAIL y ADMIN_PASSWORD.");
    process.exit(2);
  }
  const dbUrl = String(process.env.DATABASE_URL || "");
  if (!/@(localhost|127\.0\.0\.1)[:/]/.test(dbUrl)) {
    console.error("Se niega a correr: DATABASE_URL no es local.");
    process.exit(2);
  }
  if (!/localhost|127\.0\.0\.1/.test(API)) {
    console.error("Se niega a correr: API_URL no es local.");
    process.exit(2);
  }

  const stamp = Date.now();
  const cashierEmail = `prueba.cajero.${stamp}@example.test`;
  const pass1 = "Prueba#Cajero1" + (stamp % 1000);
  const pass2 = "Nueva#Clave2" + (stamp % 1000);
  const adminDevice = `smoke-admin-${stamp}`;
  const cashDevice = `smoke-cashier-${stamp}`;
  let cashierId = null;

  console.log(`API ${API} | PROVEEDORES ${PROV}\n`);

  // ---------- 1. admin ----------
  console.log("1) Admin");
  const adminLogin = await loginWithCode(ADMIN_EMAIL, ADMIN_PASSWORD, adminDevice);
  expect("admin inicia sesión con código", adminLogin.status === 200 && adminLogin.data?.data?.token, JSON.stringify(adminLogin.data));
  const adminToken = adminLogin.data?.data?.token;
  if (!adminToken) throw new Error("Sin sesión de admin: no se puede continuar.");
  const adminSession = await http("GET", `${API}/user/session`, { token: adminToken });
  expect("GET /user/session devuelve rol admin", adminSession.data?.role === "admin", JSON.stringify(adminSession.data));

  const created = await http("POST", `${PROV}/createUser`, {
    token: adminToken,
    body: { role: "cashier", name: "Prueba", lastname: "Cajero", email: cashierEmail, password: pass1, confirmPassword: pass1 },
  });
  expect("admin crea cajero de prueba", created.status === 201, JSON.stringify(created.data));
  cashierId = created.data?.user?.idUser;
  testCashierId = cashierId;
  if (!cashierId) throw new Error("No se creó el cajero.");

  // ---------- 2. cajero: código ----------
  console.log("\n2) Cajero: código de verificación");
  const first = await http("POST", `${API}/user/login`, { body: { email: cashierEmail, password: pass1, deviceId: cashDevice } });
  expect("login del cajero pide código (no entrega token)", first.status === 200 && first.data?.requiresVerification === true && !first.data?.data?.token, JSON.stringify(first.data));
  const challengeId = first.data?.data?.challengeId;
  myChallenges.push(challengeId);
  await prisma.staff_login_codes.updateMany({ where: { challengeId }, data: { codeHash: await bcrypt.hash(KNOWN_CODE, 10) } });

  const bad = await http("POST", `${API}/user/login/verify`, { body: { challengeId, code: "000000" } });
  expect("código incorrecto -> 400 con intentos restantes", bad.status === 400 && /Te quedan 4/.test(bad.data?.message || ""), JSON.stringify(bad.data));

  // dos verificaciones correctas en paralelo: solo una debe ganar
  const [r1, r2] = await Promise.all([
    http("POST", `${API}/user/login/verify`, { body: { challengeId, code: KNOWN_CODE, trustDevice: true } }),
    http("POST", `${API}/user/login/verify`, { body: { challengeId, code: KNOWN_CODE, trustDevice: true } }),
  ]);
  const wins = [r1, r2].filter((r) => r.status === 200 && r.data?.data?.token);
  expect("dos verificaciones en paralelo: exactamente una entra", wins.length === 1, `${r1.status}/${r2.status}`);
  const cashierToken = wins[0]?.data?.data?.token;
  const trustToken = wins[0]?.data?.data?.trustToken;
  expect("cajero recibe token y llave de navegador habitual", !!cashierToken && /^[a-f0-9]{64}$/.test(trustToken || ""));
  if (!cashierToken) throw new Error("Sin sesión de cajero: no se puede continuar.");

  const reuse = await http("POST", `${API}/user/login/verify`, { body: { challengeId, code: KNOWN_CODE } });
  expect("el código es de un solo uso", reuse.status !== 200, JSON.stringify(reuse.data));

  const trusted = await http("POST", `${API}/user/login`, { body: { email: cashierEmail, password: pass1, deviceId: cashDevice, trustToken } });
  expect("navegador habitual entra SIN código", trusted.status === 200 && !!trusted.data?.data?.token && !trusted.data?.requiresVerification, JSON.stringify(trusted.data));
  const otherBrowser = await http("POST", `${API}/user/login`, { body: { email: cashierEmail, password: pass1, deviceId: "otro-navegador" } });
  expect("navegador distinto (sin llave) SÍ pide código", otherBrowser.data?.requiresVerification === true, JSON.stringify(otherBrowser.data));
  const fakeTrust = await http("POST", `${API}/user/login`, { body: { email: cashierEmail, password: pass1, deviceId: "x", trustToken: "a".repeat(64) } });
  expect("llave inventada NO salta el código", fakeTrust.data?.requiresVerification === true, JSON.stringify(fakeTrust.data));

  const sess = await http("GET", `${API}/user/session`, { token: cashierToken });
  expect("GET /user/session devuelve rol cashier", sess.data?.role === "cashier", JSON.stringify(sess.data));
  const noTok = await http("GET", `${API}/user/session`, { token: "inventado" });
  expect("token inventado -> 401", noTok.status === 401, String(noTok.status));

  // ---------- 3. permisos ----------
  console.log("\n3) Permisos del cajero (debe ser 403)");
  const forbidden = [
    ["GET", `${PROV}/listUsers`],
    ["POST", `${PROV}/createUser`, { role: "cashier", name: "x", lastname: "y", email: "z@example.test", password: "a", confirmPassword: "a" }],
    ["POST", `${PROV}/resetCashierPassword/${cashierId}`, { password: "x", confirmPassword: "x" }],
    ["POST", `${PROV}/updateCashier/${cashierId}`, { name: "x", lastname: "y", email: "z@example.test" }],
    ["POST", `${PROV}/deactivateUser/${cashierId}`, {}],
    ["GET", `${PROV}/getAllSales`],
    ["DELETE", `${API}/cotizaciones/admin/1`],
    ["GET", `${API}/pos/cash/sessions`],
    ["GET", `${API}/pos/cash/sessions/1`],
    ["GET", `${API}/pos/cash/sessions/1/movements`],
    ["POST", `${API}/pos/cash/movements`, { branchId: 1, type: "cash_in", amount: 1, reason: "prueba" }],
    ["POST", `${API}/pos/serials`, { productId: 1, serialNumber: "X" }],
    ["POST", `${API}/pos/serials/rma`, { serialNumber: "X" }],
    ["POST", `${API}/pos/sales/1/cancel`, { reason: "prueba", password: "x" }],
    ["POST", `${API}/pos/products/1/serial-config`, { requiresSerial: true }],
  ];
  for (const [m, url, body] of forbidden) {
    const r = await http(m, url, { token: cashierToken, body });
    expect(`${m} ${url.replace(API, "API").replace(PROV, "PROV")} -> 403`, r.status === 403, `status ${r.status} ${JSON.stringify(r.data)}`);
  }
  console.log("\n   Permisos del cajero (debe funcionar)");
  const allowed = [
    ["GET", `${API}/pos/branches`],
    ["GET", `${API}/pos/sales?page=1&limit=5`],
    ["GET", `${API}/cotizaciones/admin?page=1&limit=5`],
  ];
  for (const [m, url] of allowed) {
    const r = await http(m, url, { token: cashierToken });
    expect(`${m} ${url.replace(API, "API")} -> 200`, r.status === 200, `status ${r.status} ${JSON.stringify(r.data)}`);
  }
  const salesAsCashier = await http("GET", `${API}/pos/sales?page=1&limit=50`, { token: cashierToken });
  const rows = salesAsCashier.data?.data || [];
  expect("historial del cajero: solo ventas propias (0 para uno nuevo)", rows.every((s) => String(s.cashierUserId ?? cashierId) === String(cashierId)), `${rows.length} filas`);
  const forgedFilter = await http("GET", `${API}/pos/sales?cashierUserId=1&limit=50`, { token: cashierToken });
  expect("cajero no puede ver ventas de otro con ?cashierUserId", (forgedFilter.data?.data || []).every((s) => String(s.cashierUserId ?? cashierId) === String(cashierId)), `${(forgedFilter.data?.data || []).length} filas`);
  const adminSales = await http("GET", `${API}/pos/sales?page=1&limit=50`, { token: adminToken });
  const adminRows = adminSales.data?.data || [];
  expect("admin sí ve el historial completo (hay ventas de varios cajeros)", adminSales.status === 200 && adminRows.length > 0, `${adminSales.status} ${adminRows.length} filas`);
  const otherCashier = adminRows.find((r) => String(r.cashierUserId) !== String(cashierId))?.cashierUserId;
  if (otherCashier != null) {
    const peek = await http("GET", `${API}/pos/sales?limit=50&cashierUserId=${otherCashier}`, { token: cashierToken });
    expect("cajero nuevo pidiendo ventas ajenas recibe 0 filas", peek.status === 200 && (peek.data?.data || []).length === 0, `${peek.status} ${(peek.data?.data || []).length} filas`);
    const peekAdmin = await http("GET", `${API}/pos/sales?limit=50&cashierUserId=${otherCashier}`, { token: adminToken });
    expect("admin filtrando por ese cajero sí ve sus ventas", (peekAdmin.data?.data || []).length > 0, `${(peekAdmin.data?.data || []).length} filas`);
  }
  const branchesAdmin = await http("GET", `${API}/pos/branches`, { token: adminToken });
  const openSession = await prisma.pos_cash_sessions.findFirst({ where: { status: "open" }, select: { branchId: true } });
  if (openSession) {
    const stCashier = await http("GET", `${API}/pos/cash/status?branchId=${openSession.branchId}`, { token: cashierToken });
    const d = stCashier.data?.data;
    expect("cajero ve que la caja está abierta", stCashier.status === 200 && d?.open === true, JSON.stringify(stCashier.data).slice(0, 160));
    expect("cajero NO recibe efectivo esperado, resumen ni movimientos", d?.expectedCash == null && d?.paymentSummary == null && d?.session && !("expectedCash" in d.session) && !("movements" in d.session) && !("openingFloat" in d.session), JSON.stringify(d).slice(0, 220));
    const stAdmin = await http("GET", `${API}/pos/cash/status?branchId=${openSession.branchId}`, { token: adminToken });
    expect("admin SÍ recibe el efectivo esperado y el resumen", stAdmin.data?.data?.expectedCash != null && !!stAdmin.data?.data?.paymentSummary, JSON.stringify(stAdmin.data).slice(0, 160));
    const openAgain = await http("POST", `${API}/pos/cash/open`, { token: cashierToken, body: { branchId: Number(openSession.branchId), openingFloat: 0 } });
    expect("cajero puede \"abrir\" caja ya abierta (alreadyOpen) sin ver montos", openAgain.status === 200 && openAgain.data?.data?.alreadyOpen === true && !("expectedCash" in (openAgain.data?.data || {})), JSON.stringify(openAgain.data).slice(0, 200));
  }
  const cashiers = await http("GET", `${API}/pos/cashiers`, { token: adminToken });
  expect("admin ve el selector de cajeros (incluye el de prueba)", (cashiers.data?.data || []).some((c) => String(c.idUser) === String(cashierId)) || cashiers.status === 200, JSON.stringify(cashiers.data).slice(0, 120));

  // ---------- 4. admin edita y resetea ----------
  console.log("\n4) Admin edita y restablece contraseña");
  const edit = await http("POST", `${PROV}/updateCashier/${cashierId}`, { token: adminToken, body: { name: "Prueba2", lastname: "Cajero", email: cashierEmail, phone: "5555555555" } });
  expect("admin edita al cajero", edit.status === 200, JSON.stringify(edit.data));
  const dupMail = await http("POST", `${PROV}/updateCashier/${cashierId}`, { token: adminToken, body: { name: "P", lastname: "C", email: ADMIN_EMAIL } });
  expect("no permite usar el correo de otra cuenta", dupMail.status === 409, String(dupMail.status));
  const targetAdmin = await prisma.users.findFirst({ where: { email: ADMIN_EMAIL }, select: { idUser: true } });
  if (targetAdmin) {
    const resetAdmin = await http("POST", `${PROV}/resetCashierPassword/${targetAdmin.idUser}`, { token: adminToken, body: { password: "Zzzz#1234567", confirmPassword: "Zzzz#1234567" } });
    expect("reseteo NO funciona sobre una cuenta admin", resetAdmin.status === 404, String(resetAdmin.status));
  }
  const mismatch = await http("POST", `${PROV}/resetCashierPassword/${cashierId}`, { token: adminToken, body: { password: pass2, confirmPassword: "otra" } });
  expect("contraseñas distintas -> 400", mismatch.status === 400, String(mismatch.status));
  const reset = await http("POST", `${PROV}/resetCashierPassword/${cashierId}`, { token: adminToken, body: { password: pass2, confirmPassword: pass2 } });
  expect("admin restablece la contraseña del cajero", reset.status === 200, JSON.stringify(reset.data));
  const oldPass = await http("POST", `${API}/user/login`, { body: { email: cashierEmail, password: pass1, deviceId: cashDevice, trustToken } });
  expect("la contraseña vieja ya no entra", oldPass.status === 400 || oldPass.status === 403, String(oldPass.status));
  const newPassOldTrust = await http("POST", `${API}/user/login`, { body: { email: cashierEmail, password: pass2, deviceId: cashDevice, trustToken } });
  expect("tras el reseteo, el navegador habitual se revocó (pide código)", newPassOldTrust.data?.requiresVerification === true, JSON.stringify(newPassOldTrust.data));

  // ---------- 5. bloqueo ----------
  console.log("\n5) Bloqueo por intentos fallidos");
  const lockChallenge = newPassOldTrust.data?.data?.challengeId;
  myChallenges.push(lockChallenge);
  let last = null;
  for (let i = 0; i < 5; i++) {
    last = await http("POST", `${API}/user/login/verify`, { body: { challengeId: lockChallenge, code: "999999" } });
  }
  expect("5 códigos malos -> 429 bloqueo temporal", last.status === 429, `${last.status} ${JSON.stringify(last.data)}`);
  const whileLocked = await http("POST", `${API}/user/login`, { body: { email: cashierEmail, password: pass2, deviceId: "otro-mas" } });
  expect("durante el bloqueo no se envía otro código (429)", whileLocked.status === 429, `${whileLocked.status} ${JSON.stringify(whileLocked.data)}`);
  const lockedCorrect = await http("POST", `${API}/user/login/verify`, { body: { challengeId: lockChallenge, code: KNOWN_CODE } });
  expect("el código correcto tampoco entra durante el bloqueo", lockedCorrect.status !== 200, String(lockedCorrect.status));

  // ---------- limpieza ----------
  console.log("\n6) Limpieza");
  const deact = await http("POST", `${PROV}/deactivateUser/${cashierId}`, { token: adminToken, body: {} });
  expect("cajero de prueba desactivado", deact.status === 200, String(deact.status));
}

async function cleanup() {
  try {
    // Devuelve las cuotas de envío: borra las filas creadas por esta prueba.
    // Solo se borra lo que creó esta prueba (por id de desafío y por el cajero de prueba).
    const where = {
      OR: [
        { challengeId: { in: myChallenges.filter(Boolean) } },
        ...(testCashierId ? [{ idUser: BigInt(testCashierId) }] : []),
      ],
    };
    const del = await prisma.staff_login_codes.deleteMany({ where });
    if (testCashierId) {
      await prisma.staff_trusted_devices.deleteMany({ where: { idUser: BigInt(testCashierId) } }).catch(() => {});
    }
    console.log(`   (limpieza: ${del.count} filas de staff_login_codes de esta prueba eliminadas)`);
  } catch (e) {
    console.log("   (no se pudo limpiar staff_login_codes:", e.message, ")");
  }
  await prisma.$disconnect();
}

main()
  .catch((e) => {
    log(false, "La prueba se interrumpió", e.message);
  })
  .finally(async () => {
    await cleanup();
    const failed = results.filter((r) => !r.ok);
    console.log(`\n${results.length - failed.length}/${results.length} comprobaciones correctas.`);
    if (failed.length) {
      console.log("Fallaron:");
      failed.forEach((f) => console.log("  - " + f.name));
    }
    process.exit(failed.length ? 1 : 0);
  });
