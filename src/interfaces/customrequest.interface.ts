import { Request } from "express";

export default interface CustomRequestI extends Request {
  idUser?: any;
  /** Rol POS resuelto por MiddlePosRoute (`admin` | `support` | `cashier`). */
  posRole?: "admin" | "support" | "cashier";
}
