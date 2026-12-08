-- link_pagos: índice por referencia.
-- Cada apertura de página de pago/estatus, consulta de estado y webhook busca el link por esta columna;
-- sin índice cada búsqueda recorre toda la tabla.
CREATE INDEX `idx_link_pagos_referencia` ON `link_pagos`(`referencia`);
