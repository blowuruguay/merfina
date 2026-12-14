/**
 * Arranque automático.
 *
 * Corre una sola vez cada vez que el servidor levanta y hace lo que
 * normalmente se haría a mano:
 *   1. Si no existen las tablas, corre migrations/001_inicial.sql
 *   2. Si hay ADMIN_EMAIL y ADMIN_PASSWORD, crea o actualiza ese usuario
 *
 * Todo idempotente: si ya está hecho, sigue de largo.
 * Si algo falla, lo deja en el log pero NO tumba el servidor.
 */
const fs = require('fs');
const path = require('path');
const bcrypt = require('bcryptjs');
const db = require('../db');

const estado = { ok: null, terminado: false, error: null };

async function importarCatalogo() {
  const { rows } = await db.query(`select count(*)::int as n from productos`);
  if (rows[0].n > 0) {
    console.log(`[arranque] Ya hay ${rows[0].n} productos, no se importa nada`);
    return;
  }
  const ruta = path.join(__dirname, '../tools/catalogo-inicial.json');
  if (!fs.existsSync(ruta)) {
    console.log('[arranque] No hay catalogo-inicial.json, salteo');
    return;
  }
  const datos = JSON.parse(fs.readFileSync(ruta, 'utf8'));
  console.log(`[arranque] Importando ${datos.length} productos...`);
  for (const p of datos) {
    await db.transaccion(async cli => {
      const { rows: r } = await cli.query(
        `insert into productos (slug, nombre, categoria_id, precio, descripcion,
                                materiales, medidas, stock, destacado, activo)
         values ($1,$2,$3,$4,$5,$6,$7,$8,coalesce($9,false),coalesce($10,true))
         returning id`,
        [p.slug, p.nombre, p.categoria_id, p.precio || 0, p.descripcion || null,
         p.materiales || null, p.medidas || null, p.stock || 1,
         p.destacado, p.activo]);
      const id = r[0].id;
      for (let i = 0; i < (p.imagenes || []).length; i++) {
        await cli.query(
          `insert into producto_imagenes (producto_id, url, alt, orden)
           values ($1,$2,$3,$4)`,
          [id, p.imagenes[i], p.nombre, i]);
      }
    });
  }
  console.log(`[arranque] Catálogo importado: ${datos.length} productos`);
}

async function tablasCreadas() {
  const { rows } = await db.query(
    `select exists (
       select 1 from information_schema.tables
        where table_schema = 'public' and table_name = 'productos'
     ) as hay`
  );
  return rows[0].hay;
}

async function migrar() {
  if (await tablasCreadas()) {
    console.log('[arranque] Las tablas ya existen, no se migra');
    return;
  }

  console.log('[arranque] Base vacía: creando las tablas...');
  const sql = fs.readFileSync(path.join(__dirname, '../migrations/001_inicial.sql'), 'utf8');
  await db.query(sql);

  const { rows } = await db.query(`select count(*)::int as n from categorias`);
  console.log(`[arranque] Tablas creadas. Categorías: ${rows[0].n}`);
}

async function crearAdmin() {
  const email = (process.env.ADMIN_EMAIL || '').trim().toLowerCase();
  const password = process.env.ADMIN_PASSWORD || '';

  if (!email || !password) {
    console.log('[arranque] Sin ADMIN_EMAIL/ADMIN_PASSWORD: no se toca ningún usuario');
    return;
  }
  if (password.length < 8) {
    console.warn('[arranque] ADMIN_PASSWORD tiene menos de 8 caracteres: usuario NO creado');
    return;
  }

  const hash = await bcrypt.hash(password, 10);
  const { rows } = await db.query(
    `insert into usuarios (email, password, nombre, rol)
     values ($1, $2, $3, 'dueño')
     on conflict (email) do update
       set password = excluded.password, activo = true
     returning email`,
    [email, hash, process.env.ADMIN_NOMBRE || 'Merfina']
  );
  console.log(`[arranque] Usuario del panel listo: ${rows[0].email}`);
}

async function reemplazarFotosCorbatas() {
  // One-shot: reemplaza las fotos de 5 corbatas por una sola foto nueva.
  // Idempotente: si la base ya tiene exactamente una imagen con la URL
  // esperada para ese slug, no hace nada. Si no, borra todas y reinserta.
  const objetivos = ['corbata-carmin','corbata-musa','corbata-escocia','corbata-oliva','corbata-vitral'];
  let cambios = 0;
  for (const slug of objetivos) {
    const { rows: pr } = await db.query(`select id, nombre from productos where slug = $1`, [slug]);
    if (!pr.length) continue;
    const prodId = pr[0].id;
    const nombre = pr[0].nombre;
    const urlNueva = `/img/productos/${slug}/1.jpg`;

    const { rows: actual } = await db.query(
      `select url from producto_imagenes where producto_id = $1 order by orden`,
      [prodId]);
    if (actual.length === 1 && actual[0].url === urlNueva) continue;

    await db.transaccion(async cli => {
      await cli.query(`delete from producto_imagenes where producto_id = $1`, [prodId]);
      await cli.query(
        `insert into producto_imagenes (producto_id, url, alt, orden) values ($1,$2,$3,0)`,
        [prodId, urlNueva, nombre]);
    });
    cambios++;
  }
  if (cambios > 0) console.log(`[arranque] Fotos de corbatas reemplazadas: ${cambios}`);
}

async function asignarPreciosCubrebotones() {
  // Precio final de cubrebotones: $1800 el par (set x2).
  // Idempotente: solo actualiza si el precio actual sigue siendo el
  // genérico de seed (100). Si ya se editó desde el panel, no se pisa.
  const slugs = [
    'alma','amapola','dalia-celeste','dalia-rosa','ebano','felino',
    'gardenia','latido','magnolia','nazar','noir','perla'
  ];
  const r = await db.query(
    `update productos set precio = 1800
      where slug = any($1) and precio = 100`,
    [slugs]);
  if (r.rowCount > 0) console.log(`[arranque] Precios de cubrebotones asignados: ${r.rowCount}`);
}

async function asignarPreciosCorbatas() {
  // Precios finales de corbatas, pedidos por la dueña.
  // Idempotente: solo actualiza si el precio actual sigue siendo el
  // genérico de seed (100). Si ya se editó desde el panel, no se pisa.
  const precios = {
    'corbata-lila':  1200,
    'corbata-gala':  1300,
    'corbata-ambar': 1500,
    'corbata-cleo':  1500,
    'corbata-nina':  1200,
    'corbata-moka':  1200
  };
  let cambios = 0;
  for (const [slug, precio] of Object.entries(precios)) {
    const r = await db.query(
      `update productos set precio = $1
        where slug = $2 and precio = 100`,
      [precio, slug]);
    if (r.rowCount > 0) cambios++;
  }
  if (cambios > 0) console.log(`[arranque] Precios de corbatas asignados: ${cambios}`);
}

async function sincronizarPrecioStockInicial() {
  // Productos del seed inicial que siguen en precio=0 y stock=1
  // (estado virgen de la primera importación): les pasa a precio 100
  // y stock 10. No toca los que ya fueron editados desde el panel.
  const r = await db.query(
    `update productos
        set precio = 100, stock = 10
      where slug = any($1)
        and precio = 0
        and stock = 1`,
    [[
      'alma','amapola','dalia-celeste','ebano','felino','gardenia',
      'latido','magnolia','nazar','noir','dalia-rosa','perla',
      'corbata-cleo','corbata-ambar','corbata-gala','corbata-lila',
      'corbata-moka','corbata-nina'
    ]]);
  if (r.rowCount > 0) console.log(`[arranque] Precio/stock inicial aplicado a ${r.rowCount} productos`);
}

async function corregirDescripcionesSeed() {
  // Correcciones puntuales de descripciones del seed inicial.
  // Solo actualiza cuando la descripción en base coincide EXACTO con la
  // vieja: así, si la dueña ya la editó desde el panel, no se le pisa.
  const correcciones = [
    {
      slug: 'amapola',
      vieja: 'Un rojo que no pide permiso. Flor rebelde y femenina, lista para transformar una camisa blanca en un gesto de autor.',
      nueva: 'Flor color granate, con detalles dorados y perla central. Aporta un toque de distinción y feminidad a cualquier camisa.'
    },
    {
      slug: 'corbata-nina',
      vieja: 'Un gesto dulce, femenino, con alma de niña bien. Para quien quiere elegancia con una sonrisa.',
      nueva: 'Un gesto dulce, femenino, con alma de niña. Para quien quiere elegancia con una sonrisa.'
    }
  ];
  for (const c of correcciones) {
    const r = await db.query(
      `update productos set descripcion = $1
        where slug = $2 and descripcion = $3`,
      [c.nueva, c.slug, c.vieja]);
    if (r.rowCount > 0) console.log(`[arranque] Descripción corregida: ${c.slug}`);
  }
}

async function sincronizarDescripciones() {
  // Para los productos del seed inicial que ya están en la base con
  // descripción vacía, les carga la descripción del catalogo-inicial.json.
  // Idempotente: solo actualiza cuando descripción es NULL o cadena vacía.
  const ruta = path.join(__dirname, '../tools/catalogo-inicial.json');
  if (!fs.existsSync(ruta)) return;
  const datos = JSON.parse(fs.readFileSync(ruta, 'utf8'));

  let actualizados = 0;
  for (const p of datos) {
    if (!p.descripcion) continue;
    const r = await db.query(
      `update productos
          set descripcion = $1
        where slug = $2
          and (descripcion is null or descripcion = '')`,
      [p.descripcion, p.slug]);
    if (r.rowCount > 0) actualizados++;
  }
  if (actualizados > 0) {
    console.log(`[arranque] Descripciones sincronizadas: ${actualizados}`);
  }
}

async function sincronizarProductosNuevos() {
  // Inserta en la base los productos del catalogo-inicial.json que
  // todavía no existan por slug. Idempotente: no toca los existentes
  // (ni precio, ni stock, ni descripción). Sirve para sumar productos
  // nuevos al seed después de la primera importación.
  const ruta = path.join(__dirname, '../tools/catalogo-inicial.json');
  if (!fs.existsSync(ruta)) return;
  const datos = JSON.parse(fs.readFileSync(ruta, 'utf8'));
  let agregados = 0;
  for (const p of datos) {
    const { rows } = await db.query(
      `select id from productos where slug = $1`, [p.slug]);
    if (rows.length > 0) continue;
    await db.transaccion(async cli => {
      const { rows: r } = await cli.query(
        `insert into productos (slug, nombre, categoria_id, precio, descripcion,
                                materiales, medidas, stock, destacado, activo)
         values ($1,$2,$3,$4,$5,$6,$7,$8,coalesce($9,false),coalesce($10,true))
         returning id`,
        [p.slug, p.nombre, p.categoria_id, p.precio || 0, p.descripcion || null,
         p.materiales || null, p.medidas || null, p.stock || 1,
         p.destacado, p.activo]);
      const id = r[0].id;
      for (let i = 0; i < (p.imagenes || []).length; i++) {
        await cli.query(
          `insert into producto_imagenes (producto_id, url, alt, orden)
           values ($1,$2,$3,$4)`,
          [id, p.imagenes[i], p.nombre, i]);
      }
    });
    agregados++;
  }
  if (agregados > 0) console.log(`[arranque] Productos nuevos del seed agregados: ${agregados}`);
}

async function migrarCamposPedidos() {
  // Idempotente: agrega columnas nuevas si no existen.
  try {
    await db.query(`alter table pedidos
      add column if not exists metodo_pago text,
      add column if not exists envio_modalidad text`);

    // Ajustes bancarios default (si no existen)
    const defaults = {
      banco_nombre:   'BROU',
      banco_titular:  'Mercedes',
      banco_cuenta:   'CA 001220510-00003',
      banco_sucursal: '',
      banco_rut:      '',
      banco_email:    'hola@merfina.uy'
    };
    for (const [clave, valor] of Object.entries(defaults)) {
      await db.query(
        `insert into ajustes (clave, valor) values ($1, $2)
         on conflict (clave) do nothing`,
        [clave, JSON.stringify(valor)]);
    }
  } catch (err) {
    console.log('[arranque] migración de pedidos saltada:', err.message);
  }
}

async function corregirDatosBancarios() {
  // Reemplaza los datos bancarios placeholder (Itaú de ejemplo) por los
  // reales de BROU/Mercedes. Idempotente: solo actualiza cada clave si
  // su valor sigue siendo el placeholder original. Si ya se editó desde
  // el panel, no se pisa.
  const correcciones = [
    { clave: 'banco_nombre',   viejo: 'Itaú',          nuevo: 'BROU' },
    { clave: 'banco_titular',  viejo: 'Merfina Joyas', nuevo: 'Mercedes' },
    { clave: 'banco_cuenta',   viejo: '1234567',       nuevo: 'CA 001220510-00003' },
    { clave: 'banco_sucursal', viejo: '00',            nuevo: '' }
  ];
  for (const c of correcciones) {
    const r = await db.query(
      `update ajustes set valor = $1
        where clave = $2 and valor = $3`,
      [JSON.stringify(c.nuevo), c.clave, JSON.stringify(c.viejo)]);
    if (r.rowCount > 0) console.log(`[arranque] Dato bancario actualizado: ${c.clave}`);
  }
}

async function limpiarCategorias() {
  // Idempotente: solo actúa si las tablas existen y hace falta.
  try {
    // Renombra "Corbatas joya" a "Corbatas" si quedó así del seed viejo
    await db.query(
      `update categorias set nombre = 'Corbatas'
         where id = 'corbatas' and nombre <> 'Corbatas'`);
    // Borra la categoría 'otros' si existe y no tiene productos asociados
    const { rows } = await db.query(
      `select exists(
         select 1 from categorias where id = 'otros'
       ) as hay`);
    if (rows[0].hay) {
      const { rows: prodRows } = await db.query(
        `select count(*)::int as n from productos where categoria_id = 'otros'`);
      if (prodRows[0].n === 0) {
        await db.query(`delete from categorias where id = 'otros'`);
        console.log('[arranque] Categoría "otros" eliminada');
      }
    }
  } catch (err) {
    console.log('[arranque] limpieza de categorías saltada:', err.message);
  }
}

async function preparar() {
  try {
    await migrar();
    await crearAdmin();
    await importarCatalogo();
    await sincronizarProductosNuevos();
    await limpiarCategorias();
    await migrarCamposPedidos();
    await corregirDatosBancarios();
    await sincronizarDescripciones();
    await corregirDescripcionesSeed();
    await sincronizarPrecioStockInicial();
    await reemplazarFotosCorbatas();
    await asignarPreciosCubrebotones();
    await asignarPreciosCorbatas();
    estado.ok = true;
  } catch (err) {
    console.error('[arranque] Falló:', err.message);
    estado.ok = false;
    estado.error = err.message;
  } finally {
    estado.terminado = true;
  }
}

module.exports = { preparar, estado };
