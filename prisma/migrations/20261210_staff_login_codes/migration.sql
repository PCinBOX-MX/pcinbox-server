-- Códigos de verificación por correo para el inicio de sesión de admin y cajero.
CREATE TABLE `staff_login_codes` (
  `id` BIGINT NOT NULL AUTO_INCREMENT,
  `challengeId` VARCHAR(64) NOT NULL,
  `idUser` BIGINT NOT NULL,
  `codeHash` VARCHAR(255) NOT NULL,
  `deviceHash` VARCHAR(64) NULL,
  `clientIp` VARCHAR(64) NULL,
  `resendCount` INT NOT NULL DEFAULT 0,
  `verifyAttempts` INT NOT NULL DEFAULT 0,
  `lastSentAt` DATETIME(0) NOT NULL,
  `expiresAt` DATETIME(0) NOT NULL,
  `consumedAt` DATETIME(0) NULL,
  `lockedAt` DATETIME(0) NULL,
  `verifyingUntil` DATETIME(0) NULL,
  `createdAt` DATETIME(0) NOT NULL DEFAULT CURRENT_TIMESTAMP(0),
  PRIMARY KEY (`id`),
  UNIQUE INDEX `staff_login_codes_challengeId_key` (`challengeId`),
  INDEX `staff_login_codes_idUser_idx` (`idUser`),
  INDEX `staff_login_codes_deviceHash_idx` (`deviceHash`),
  INDEX `staff_login_codes_createdAt_idx` (`createdAt`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
