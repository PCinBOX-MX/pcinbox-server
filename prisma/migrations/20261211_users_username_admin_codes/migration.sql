-- Nombre de usuario para iniciar sesión (cajeros) y códigos de verificación del admin
-- para dar de alta usuarios.
ALTER TABLE `users`
  ADD COLUMN `username` VARCHAR(40) NULL,
  ADD UNIQUE INDEX `users_username_key` (`username`);

CREATE TABLE `admin_action_codes` (
  `id` BIGINT NOT NULL AUTO_INCREMENT,
  `idUser` BIGINT NOT NULL,
  `purpose` VARCHAR(32) NOT NULL,
  `codeHash` VARCHAR(255) NOT NULL,
  `attempts` INT NOT NULL DEFAULT 0,
  `lastSentAt` DATETIME(0) NOT NULL,
  `expiresAt` DATETIME(0) NOT NULL,
  `consumedAt` DATETIME(0) NULL,
  `createdAt` DATETIME(0) NOT NULL DEFAULT CURRENT_TIMESTAMP(0),
  PRIMARY KEY (`id`),
  INDEX `admin_action_codes_idUser_purpose_idx` (`idUser`, `purpose`),
  INDEX `admin_action_codes_createdAt_idx` (`createdAt`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
