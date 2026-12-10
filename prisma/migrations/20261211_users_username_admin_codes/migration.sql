-- Nombre de usuario para iniciar sesión (cajeros).
ALTER TABLE `users`
  ADD COLUMN `username` VARCHAR(40) NULL,
  ADD UNIQUE INDEX `users_username_key` (`username`);
