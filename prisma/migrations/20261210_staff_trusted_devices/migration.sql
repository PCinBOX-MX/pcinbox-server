-- Dispositivos de confianza del personal (login con código solo en dispositivos nuevos
-- o cuando vence la confianza).
CREATE TABLE `staff_trusted_devices` (
  `id` BIGINT NOT NULL AUTO_INCREMENT,
  `idUser` BIGINT NOT NULL,
  `tokenHash` VARCHAR(64) NOT NULL,
  `userAgent` VARCHAR(255) NULL,
  `clientIp` VARCHAR(64) NULL,
  `createdAt` DATETIME(0) NOT NULL DEFAULT CURRENT_TIMESTAMP(0),
  `expiresAt` DATETIME(0) NOT NULL,
  `lastUsedAt` DATETIME(0) NULL,
  PRIMARY KEY (`id`),
  UNIQUE INDEX `staff_trusted_devices_tokenHash_key` (`tokenHash`),
  INDEX `staff_trusted_devices_idUser_idx` (`idUser`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
