import {argentinaDate} from './auth.mjs';

export const TIENDANUBE_OBJECTIVE_SCOPE = '__tiendanube__';

// Acceso ligado a la cuenta actual de Yeni; no habilita Tiendanube para otras vendedoras.
export const canViewTiendaNube = user => user?.rol === 'direccion' ||
  (user?.rol === 'vendedora' && user.usuario === 'yeni' && user.vendedora === 'Yeni');

export async function readDataset(db) {
  const rows = (await db.prepare('SELECT payload FROM dataset ORDER BY id').all()).results;
  if (!rows.length) return {};
  return JSON.parse(rows.map(row => row.payload).join(''));
}

export async function writeDataset(db, raw) {
  const json = JSON.stringify(raw);
  const statements = [];
  let chunks = 0;
  for (let i = 0, id = 0; i < json.length; i += 7000, id++) {
    statements.push(db.prepare(`INSERT INTO dataset (id,payload,updated_at) VALUES (?,?,datetime('now'))
      ON CONFLICT(id) DO UPDATE SET payload=excluded.payload,updated_at=excluded.updated_at
      WHERE dataset.payload IS NOT excluded.payload`)
      .bind(id, json.slice(i, i + 7000)));
    chunks++;
  }
  // El batch es una transacción: una lectura ve un snapshot completo, incluso
  // si falla un fragmento o el nuevo JSON es más corto. La comparación ocurre
  // en SQL, sin una lectura previa que pueda quedar obsoleta entre dos syncs.
  statements.push(db.prepare('DELETE FROM dataset WHERE id >= ?').bind(chunks));
  const results = await db.batch(statements);
  console.log(JSON.stringify({event: 'd1_dataset_write', chunks,
    queries: statements.length,
    rowsRead: results?.reduce((n, r) => n + Number(r.meta?.rows_read || 0), 0),
    rowsWritten: results?.reduce((n, r) => n + Number(r.meta?.rows_written || 0), 0)}));
}

export async function readObjectives(db, mes) {
  const rows = (await db.prepare('SELECT alcance,objetivo FROM objetivos WHERE mes = ?').bind(mes).all()).results;
  const result = {empresa: 0, tiendanube: 0, vendedoras: {}};
  for (const row of rows) {
    if (row.alcance === 'empresa') result.empresa = Number(row.objetivo) || 0;
    else if (row.alcance === TIENDANUBE_OBJECTIVE_SCOPE) result.tiendanube = Number(row.objetivo) || 0;
    else result.vendedoras[row.alcance] = Number(row.objetivo) || 0;
  }
  return result;
}

export async function objectives(db, user, mesInput) {
  const mes = /^\d{4}-\d{2}$/.test(String(mesInput || '')) ? mesInput : argentinaDate(new Date(), 'yyyy-MM');
  const obj = await readObjectives(db, mes);
  if (user.rol !== 'direccion') {
    return {ok: true, mes, objetivos: {empresa: 0, tiendanube: 0, vendedoras: {}},
      mio: obj.vendedoras[user.vendedora] || 0,
      tiendanube: canViewTiendaNube(user) ? obj.tiendanube : 0};
  }
  return {ok: true, mes, objetivos: obj};
}

export async function saveObjectives(db, input) {
  const mes = String(input.mes || '');
  if (!/^\d{4}-\d{2}$/.test(mes)) return {ok: false, error: 'El mes tiene que venir como AAAA-MM.'};
  const desired = new Map();
  for (const row of Array.isArray(input.filas) ? input.filas : []) {
    const scope = String(row.alcance || '').trim(), amount = Number(row.objetivo) || 0;
    if (scope && Number.isFinite(amount) && amount > 0) desired.set(scope, amount);
  }
  const statements = [db.prepare('DELETE FROM objetivos WHERE mes = ?').bind(mes)];
  for (const [scope, amount] of desired) {
    statements.push(db.prepare('INSERT INTO objetivos (mes,alcance,objetivo) VALUES (?,?,?)').bind(mes, scope, amount));
  }
  await db.batch(statements);
  const confirmed = await readObjectives(db, mes);
  return {ok: true, mes, guardadas: desired.size, objetivos: confirmed};
}

export function trimToSeller(raw, seller) {
  const index = raw.dict?.VEN?.indexOf(seller) ?? -1;
  if (index < 0) return null;
  const onlyMine = rows => (rows || []).filter(row => row[1] === index)
    .map(row => { const copy = row.slice(); copy[1] = 0; return copy; });
  return {...raw, O: onlyMine(raw.O), L: onlyMine(raw.L), P: onlyMine(raw.P),
    C: onlyMine(raw.C), dict: {...raw.dict, VEN: [seller]}};
}

export async function dataResponse(db, user) {
  const mes = argentinaDate(new Date(), 'yyyy-MM');
  const obj = await readObjectives(db, mes);
  const raw = await readDataset(db);
  if (user.rol === 'direccion') return {ok: true, objetivo: {mes, empresa: obj.empresa, tiendanube: obj.tiendanube, vendedoras: obj.vendedoras}, raw};
  if (!raw.dict && !canViewTiendaNube(user)) return {ok: true, objetivo: {mes, mio: 0}, raw: {}};
  const recortado = trimToSeller(raw, user.vendedora) || (canViewTiendaNube(user)
    ? {...raw, O: [], L: [], P: [], C: [], dict: {CAN: [], TIPO: [], PROV: [], IND: [], CAT: [], MON: [], STAGE: [], ...raw.dict, VEN: [user.vendedora]}} : null);
  if (!recortado) return {ok: false, code: 'sin_vendedora', error: 'No encontramos tus ventas.', vendedora: user.vendedora};
  return {ok: true, perfilTiendanube: canViewTiendaNube(user),
    objetivo: {mes, mio: obj.vendedoras[user.vendedora] || 0,
      tiendanube: canViewTiendaNube(user) ? obj.tiendanube : 0}, raw: recortado};
}
