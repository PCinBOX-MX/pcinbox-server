import { Router } from "express";
import {
  Login,
  LoginVerifyCode,
  LoginResendCode,
  SessionInfo,
  RequestAdminActionCode,
  Register,
  ResendRegisterCode,
  ConfirmRegister,
  uploadPhoto,
  deletePhoto,
  getPhotoUser,
  LoginGoogle,
  ChangePassword,
  removeAccount,
  getPhone,
  updatePhone,
  dismissPhonePrompt,
} from "../../controllers/users/user.controller";

import { MiddleAuthRoute } from "../../middleware/index.middleware";
import multer, { memoryStorage } from "multer";
const upload = multer({ storage: memoryStorage() });

const router = Router();

router.post("/login", Login);
router.post("/login/verify", LoginVerifyCode);
router.get("/session", MiddleAuthRoute, SessionInfo);
router.post("/login/resend-code", LoginResendCode);
router.post("/admin-code", MiddleAuthRoute, RequestAdminActionCode);
router.post("/loginGoogle", LoginGoogle);
router.post("/register", Register);
router.post("/register/resend-code", ResendRegisterCode);
router.post("/register/confirm", ConfirmRegister);
router.post(
  "/uploadPhotoUser",
  MiddleAuthRoute,
  upload.single("file"),
  uploadPhoto
);
router.post("/changePassword", MiddleAuthRoute, ChangePassword);
router.get("/getPhone", MiddleAuthRoute, getPhone);
router.post("/updatePhone", MiddleAuthRoute, updatePhone);
router.post("/dismissPhonePrompt", MiddleAuthRoute, dismissPhonePrompt);
router.delete("/deletePhotoUser", MiddleAuthRoute, deletePhoto);
router.get("/getPhotoUser", MiddleAuthRoute, getPhotoUser);
router.post("/removeAccount", MiddleAuthRoute, removeAccount);
export default router;
