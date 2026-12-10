import CustomRequestI from "../interfaces/customrequest.interface";

/**
 * Alcance de datos del POS.
 * - cashier: solo ve lo que él mismo cobró → devuelve su idUser.
 * - admin / support: ven todo → devuelve null.
 */
export function posOwnScopeUserId(req: CustomRequestI): number | null {
  if (req.posRole !== "cashier") return null;
  const id = Number(req.idUser);
  return Number.isSafeInteger(id) && id > 0 ? id : -1;
}
