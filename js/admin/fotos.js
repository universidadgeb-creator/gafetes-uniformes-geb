// Fotos de los uniformes. Cada foto es de la prenda completa (todas sus tallas comparten `fotoId`).
//
// Se guardan comprimidas dentro de Firestore, en la colección `config` (solo administradores), en dos
// documentos: foto-<id> (miniatura para la tabla) y foto-<id>-grande (se baja solo al abrirla).
// No usan Firebase Storage porque pide plan de pago.
import { deleteDoc, db, doc, getDoc, serverTimestamp, writeBatch } from '../firebase.js'
import { estado } from './estado.js'
import { fotosHuerfanas } from './importar.js'

const LADO_MINI = 240
const LADO_GRANDE = 1100
const MAXIMO = 700_000 // caracteres; un documento de Firestore admite 1 MB
const refMini = (id) => doc(db, 'config', `foto-${id}`)
const refGrande = (id) => doc(db, 'config', `foto-${id}-grande`)

const minis = new Map() // fotoId → imagen | Promise
const grandes = new Map()

async function leer(cache, ref, id) {
  if (cache.has(id)) return cache.get(id)
  const promesa = getDoc(ref(id)).then((s) => {
    const imagen = s.exists() ? String(s.data().imagen ?? '') : ''
    return imagen.startsWith('data:image/') ? imagen : null
  })
  cache.set(id, promesa)
  try {
    const imagen = await promesa
    cache.set(id, imagen)
    return imagen
  } catch (e) {
    cache.delete(id) // sin conexión: se vuelve a intentar la próxima vez
    throw e
  }
}

export const leerMini = (id) => leer(minis, refMini, id)
export const leerGrande = (id) => leer(grandes, refGrande, id)
// Miniatura ya descargada (para pintar la tabla sin parpadeos) o null.
export const miniLista = (id) => (typeof minis.get(id) === 'string' ? minis.get(id) : null)

// ---------- Comprimir ----------

function reducir(bitmap, lado, calidad) {
  const escala = Math.min(1, lado / Math.max(bitmap.width, bitmap.height))
  const lienzo = document.createElement('canvas')
  lienzo.width = Math.max(1, Math.round(bitmap.width * escala))
  lienzo.height = Math.max(1, Math.round(bitmap.height * escala))
  const ctx = lienzo.getContext('2d')
  ctx.fillStyle = '#ffffff' // los PNG transparentes quedan sobre blanco
  ctx.fillRect(0, 0, lienzo.width, lienzo.height)
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(bitmap, 0, 0, lienzo.width, lienzo.height)
  return lienzo.toDataURL('image/jpeg', calidad)
}

async function comprimir(archivo) {
  let bitmap
  try {
    bitmap = await createImageBitmap(archivo, { imageOrientation: 'from-image' })
  } catch {
    throw new Error('No pude abrir esa imagen. Usa una foto JPG, PNG o WEBP.')
  }
  try {
    const mini = reducir(bitmap, LADO_MINI, 0.8)
    for (const [lado, calidad] of [[LADO_GRANDE, 0.82], [LADO_GRANDE, 0.65], [800, 0.65], [600, 0.6]]) {
      const grande = reducir(bitmap, lado, calidad)
      if (grande.length <= MAXIMO) return { mini, grande }
    }
    throw new Error('La imagen es demasiado pesada. Prueba con otra foto.')
  } finally {
    bitmap.close()
  }
}

// ---------- Guardar y quitar ----------

const articulosDe = (grupo) => estado.articulos.filter((a) => a.grupo === grupo)
export const fotoDeGrupo = (grupo) => articulosDe(grupo).find((a) => a.fotoId)?.fotoId ?? null

export async function guardarFoto(grupo, archivo) {
  const { mini, grande } = await comprimir(archivo)
  const articulos = articulosDe(grupo)
  if (!articulos.length) throw new Error('Ese uniforme ya no existe.')
  const anteriores = articulos.map((a) => a.fotoId)
  // Id nuevo en cada cambio: así ningún dispositivo se queda con la foto vieja en memoria.
  const id = crypto.randomUUID().replaceAll('-', '').slice(0, 20)
  const lote = writeBatch(db)
  lote.set(refMini(id), { imagen: mini, creadoEn: serverTimestamp() })
  lote.set(refGrande(id), { imagen: grande, creadoEn: serverTimestamp() })
  for (const a of articulos) lote.update(doc(db, 'articulos', a.id), { fotoId: id, actualizadoEn: serverTimestamp() })
  await lote.commit()
  minis.set(id, mini)
  grandes.set(id, grande)
  await borrarSinUso(anteriores, articulos.map((a) => a.id))
}

export async function quitarFoto(grupo) {
  const articulos = articulosDe(grupo)
  const anteriores = articulos.map((a) => a.fotoId)
  const lote = writeBatch(db)
  for (const a of articulos) lote.update(doc(db, 'articulos', a.id), { fotoId: null, actualizadoEn: serverTimestamp() })
  await lote.commit()
  await borrarSinUso(anteriores, articulos.map((a) => a.id))
}

// Borra las fotos que ya no usa ningún artículo. `soltados`: artículos que dejaron de usarlas (o se borraron).
// Si algo falla aquí solo queda una foto guardada de más, por eso no interrumpe la acción principal.
export async function borrarSinUso(candidatas, soltados) {
  const huerfanas = fotosHuerfanas(estado.articulos, candidatas, soltados)
  try {
    await Promise.all(huerfanas.flatMap((id) => [deleteDoc(refMini(id)), deleteDoc(refGrande(id))]))
  } catch (e) {
    console.error('No se pudo borrar la foto anterior', e)
  }
  for (const id of huerfanas) {
    minis.delete(id)
    grandes.delete(id)
  }
}
