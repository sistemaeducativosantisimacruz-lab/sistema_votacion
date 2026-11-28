"use server";

import { cookies } from "next/headers";
import { supabaseAdmin } from "@/lib/supabaseAdmin";
import { getAdminSession, getVoterSession, clearVoterSession, setVoterSession } from "@/lib/auth";

// Helper para verificar permisos de administración (superadmin o admin)
async function ensureSuperAdmin() {
  const session = await getAdminSession();
  if (!session || (session.rol !== "superadmin" && session.rol !== "admin")) {
    throw new Error("No tienes permisos de administrador para realizar esta acción.");
  }
  return session;
}

function normalizeDni8(raw?: string | null): string {
  const digits = (raw || "").toString().replace(/\D/g, "").trim();
  return digits ? digits.padStart(8, "0") : "";
}

async function fetchAllRows<T = any>(
  table: string,
  columns: string,
  applyFilter?: (q: any) => any,
  orderBy: string = "id"
): Promise<T[]> {
  const rows: T[] = [];
  let from = 0;
  const step = 1000;

  while (true) {
    let query = supabaseAdmin.from(table).select(columns);
    if (applyFilter) {
      query = applyFilter(query);
    }
    const { data, error } = await query
      .order(orderBy, { ascending: true })
      .range(from, from + step - 1);

    if (error) throw error;
    if (!data || data.length === 0) break;

    rows.push(...(data as T[]));
    if (data.length < step) break;
    from += step;
  }

  return rows;
}

function buildVotedLookups(votes: Array<{ familia_id?: string | null }>) {
  const votedFamiliaIds = new Set<string>();
  const votedDniTokens = new Set<string>();

  for (const v of votes) {
    const fId = (v.familia_id || "").trim();
    if (!fId) continue;
    votedFamiliaIds.add(fId);
    const parts = fId.replace(/^FAM-/i, "").split(/[^0-9]+/);
    for (const part of parts) {
      const norm = normalizeDni8(part);
      if (norm && norm.length === 8) votedDniTokens.add(norm);
    }
  }

  return { votedFamiliaIds, votedDniTokens };
}

/**
 * Consolida el estado real de votación por familia cruzando `apoderados` con `votos_apafa`.
 * Si `persistSync` es true, actualiza en BD los registros de familias votantes cuyo `ya_voto` quedó en false.
 */
async function reconcileFamiliesWithVotes<T extends {
  id?: string;
  dni?: string | null;
  familia_id?: string | null;
  ya_voto?: boolean | null;
  voto_emitido_por?: string | null;
}>(
  apoderados: T[],
  votes: Array<{ familia_id?: string | null }>,
  persistSync: boolean = false
) {
  const { votedFamiliaIds, votedDniTokens } = buildVotedLookups(votes);
  const familiasMap = new Map<string, T[]>();

  for (const a of apoderados) {
    const famKey = (a.familia_id || "").trim() || `FAM-${normalizeDni8(a.dni)}`;
    if (!familiasMap.has(famKey)) {
      familiasMap.set(famKey, []);
    }
    familiasMap.get(famKey)!.push(a);
  }

  let familiasVotaron = 0;
  const updatesByDetail = new Map<string, string[]>();

  for (const [famKey, members] of familiasMap.entries()) {
    const hasFlag = members.some(m => Boolean(m.ya_voto));
    const matchesBallot =
      votedFamiliaIds.has(famKey) ||
      members.some(m => {
        const d = normalizeDni8(m.dni);
        return Boolean(d && votedDniTokens.has(d));
      });

    if (!hasFlag && !matchesBallot) continue;

    familiasVotaron++;
    const existingDetail = members.find(m => m.voto_emitido_por)?.voto_emitido_por || "Voto registrado en urna";

    for (const m of members) {
      const targetDetail = m.voto_emitido_por || existingDetail;
      if (!m.ya_voto && persistSync && m.id) {
        if (!updatesByDetail.has(targetDetail)) {
          updatesByDetail.set(targetDetail, []);
        }
        updatesByDetail.get(targetDetail)!.push(m.id);
      }
      m.ya_voto = true;
      if (!m.voto_emitido_por) {
        m.voto_emitido_por = targetDetail;
      }
    }
  }

  if (persistSync && updatesByDetail.size > 0) {
    for (const [detail, ids] of updatesByDetail.entries()) {
      for (let i = 0; i < ids.length; i += 100) {
        const chunk = ids.slice(i, i + 100);
        await supabaseAdmin
          .from("apoderados")
          .update({
            ya_voto: true,
            voto_emitido_por: detail
          })
          .in("id", chunk);
      }
    }
  }

  return {
    totalFamilias: familiasMap.size,
    familiasVotaron
  };
}

// -------------------------------------------------------------
// 1. AUTENTICACIÓN Y EMISIÓN DE VOTO APAFA
// -------------------------------------------------------------

export async function loginApafaVoterAction(dni: string) {
  try {
    const rawClean = (dni || "").replace(/\D/g, "").trim();
    if (!rawClean) {
      return { error: "Por favor, ingresa un número de DNI válido." };
    }

    const padded8 = rawClean.padStart(8, "0");
    const unpadded = rawClean.replace(/^0+/, "");
    const rawTrimmed = (dni || "").trim();

    // Buscar por DNI normalizado de 8 dígitos, sin ceros iniciales, o texto original
    const candidates = Array.from(new Set([rawClean, padded8, unpadded, rawTrimmed])).filter(Boolean);
    const filterConditions = candidates.map(c => `dni.eq.${c}`).join(",");

    const { data, error } = await supabaseAdmin
      .from("apoderados")
      .select("*")
      .or(filterConditions)
      .limit(1)
      .maybeSingle();

    if (error) {
      if (error.message.includes("does not exist") || error.code === "42P01") {
        return { error: "La tabla de apoderados aún no ha sido creada en la base de datos. Por favor ejecute el script supabase_apafa.sql en Supabase." };
      }
      return { error: "Error al consultar el padrón de APAFA: " + error.message };
    }

    if (!data) {
      return { error: "DNI no encontrado en el padrón electoral de padres de familia (APAFA)." };
    }

    if (data.ya_voto) {
      const infoVoto = data.voto_emitido_por ? ` (${data.voto_emitido_por})` : "";
      return { error: `Esta familia ya ha emitido su voto.${infoVoto}` };
    }

    await setVoterSession({
      id: data.id,
      dni: data.dni,
      nombres: data.nombres,
      apellidos: data.apellidos,
      grado: data.grado || "",
      seccion: data.seccion || "",
      nivel: data.nivel || "",
      tipo: "apoderado",
      familia_id: data.familia_id,
      parentesco: data.parentesco || "APODERADO",
    });

    return { success: true };
  } catch (err: any) {
    return { error: err.message || "Error al iniciar sesión como apoderado." };
  }
}

export async function submitVoteApafaAction(eleccionId: string, partidoId: string | null) {
  try {
    const user = await getVoterSession();

    if (!user || user.tipo !== "apoderado") {
      return { error: "Sesión de votante de APAFA inválida o expirada." };
    }

    // 1. Doble verificación de que la familia no haya votado
    const { data: apoderado, error: checkError } = await supabaseAdmin
      .from("apoderados")
      .select("ya_voto, familia_id, nombres, apellidos, parentesco, dni")
      .eq("id", user.id)
      .single();

    if (checkError || !apoderado) {
      return { error: "Error al verificar la identidad del apoderado." };
    }

    if (apoderado.ya_voto) {
      await clearVoterSession();
      return { error: "Esta familia ya ha emitido su voto." };
    }

    // 2. Verificar que la elección de APAFA siga activa
    const { data: election, error: electionErr } = await supabaseAdmin
      .from("elecciones_apafa")
      .select("esta_activa")
      .eq("id", eleccionId)
      .single();

    if (electionErr || !election || !election.esta_activa) {
      await clearVoterSession();
      return { error: "La votación de APAFA está cerrada o no se encuentra activa en este momento." };
    }

    // 3. Insertar voto anónimo en votos_apafa
    const { error: voteErr } = await supabaseAdmin.from("votos_apafa").insert({
      eleccion_id: eleccionId,
      partido_id: partidoId,
      familia_id: apoderado.familia_id,
      grado_votante: user.grado,
      seccion_votante: user.seccion,
      nivel_votante: user.nivel,
    });

    if (voteErr) {
      throw voteErr;
    }

    // 4. Marcar a TODOS los apoderados con este familia_id como ya_voto = true
    const detalleVoto = `Votó ${apoderado.parentesco || 'Apoderado'}: ${apoderado.apellidos}, ${apoderado.nombres} (DNI ${apoderado.dni})`;
    if (apoderado.familia_id) {
      const { error: apoderadoErr } = await supabaseAdmin
        .from("apoderados")
        .update({
          ya_voto: true,
          voto_emitido_por: detalleVoto
        })
        .eq("familia_id", apoderado.familia_id);

      if (apoderadoErr) throw apoderadoErr;
    } else {
      const { error: apoderadoErr } = await supabaseAdmin
        .from("apoderados")
        .update({
          ya_voto: true,
          voto_emitido_por: detalleVoto
        })
        .eq("id", user.id);

      if (apoderadoErr) throw apoderadoErr;
    }

    await clearVoterSession();
    return { success: true };
  } catch (err: any) {
    return { error: err.message || "Error interno al procesar el voto de APAFA." };
  }
}

// -------------------------------------------------------------
// 2. GESTIÓN DE PLANTILLAS Y ELECCIONES APAFA (ADMIN)
// -------------------------------------------------------------

export async function getCargosApafaAction() {
  try {
    const requiredCargos = [
      { descripcion: "Presidente", orden: 1 },
      { descripcion: "Vicepresidente", orden: 2 },
      { descripcion: "Tesorero(a)", orden: 3 },
      { descripcion: "Secretario(a)", orden: 4 },
      { descripcion: "Vocal 1", orden: 5 },
      { descripcion: "Vocal 2", orden: 6 },
      { descripcion: "Vocal 3", orden: 7 }
    ];

    const { data: existing, error } = await supabaseAdmin
      .from("cargos_apafa")
      .select("*")
      .order("orden", { ascending: true });

    if (error) {
      return {
        data: requiredCargos.map((c, i) => ({ id: String(i + 1), ...c }))
      };
    }

    const existingNames = (existing || []).map(c => c.descripcion.toLowerCase().trim());
    const isExact = existing && existing.length === 7 &&
      existingNames.some(n => n.includes("presidente") && !n.includes("vice")) &&
      existingNames.some(n => n.includes("vice")) &&
      existingNames.some(n => n.includes("tesorer")) &&
      existingNames.some(n => n.includes("secretar")) &&
      existingNames.some(n => n === "vocal 1") &&
      existingNames.some(n => n === "vocal 2") &&
      existingNames.some(n => n === "vocal 3");

    if (!isExact) {
      await supabaseAdmin.from("cargos_apafa").delete().neq("id", "00000000-0000-0000-0000-000000000000");
      const { data: created } = await supabaseAdmin
        .from("cargos_apafa")
        .insert(requiredCargos)
        .select("*")
        .order("orden", { ascending: true });
      return { data: created || requiredCargos.map((c, i) => ({ id: String(i + 1), ...c })) };
    }

    return { data: existing };
  } catch (err: any) {
    return {
      data: [
        { id: "1", descripcion: "Presidente", orden: 1 },
        { id: "2", descripcion: "Vicepresidente", orden: 2 },
        { id: "3", descripcion: "Tesorero(a)", orden: 3 },
        { id: "4", descripcion: "Secretario(a)", orden: 4 },
        { id: "5", descripcion: "Vocal 1", orden: 5 },
        { id: "6", descripcion: "Vocal 2", orden: 6 },
        { id: "7", descripcion: "Vocal 3", orden: 7 }
      ]
    };
  }
}

export async function searchApoderadosAction(query: string) {
  try {
    const cleanQuery = query.trim();
    if (!cleanQuery) return { data: [] };

    // Si es búsqueda numérica (DNI)
    if (/^\d+$/.test(cleanQuery)) {
      const { data, error } = await supabaseAdmin
        .from("apoderados")
        .select("id, dni, nombres, apellidos, parentesco, hijos, grado, seccion, nivel, familia_id")
        .ilike("dni", `%${cleanQuery}%`)
        .order("apellidos", { ascending: true })
        .limit(12);

      if (error) throw error;
      return { data: data || [] };
    }

    // Si son palabras (nombres y/o apellidos)
    const words = cleanQuery.split(/\s+/).filter(Boolean);
    if (words.length === 1) {
      const term = words[0];
      const { data, error } = await supabaseAdmin
        .from("apoderados")
        .select("id, dni, nombres, apellidos, parentesco, hijos, grado, seccion, nivel, familia_id")
        .or(`dni.ilike.%${term}%,nombres.ilike.%${term}%,apellidos.ilike.%${term}%`)
        .order("apellidos", { ascending: true })
        .limit(12);

      if (error) throw error;
      return { data: data || [] };
    } else {
      // Múltiples palabras: ej "Juan Perez" o "Perez Juan"
      const orConditions = words.map(w => `nombres.ilike.%${w}%,apellidos.ilike.%${w}%`).join(",");
      const { data, error } = await supabaseAdmin
        .from("apoderados")
        .select("id, dni, nombres, apellidos, parentesco, hijos, grado, seccion, nivel, familia_id")
        .or(orConditions)
        .limit(30);

      if (error) throw error;

      // Ordenar priorizando coincidencias que contengan más palabras buscadas
      const sorted = (data || []).sort((a: any, b: any) => {
        const fullA = `${a.apellidos || ""} ${a.nombres || ""} ${a.dni || ""}`.toLowerCase();
        const fullB = `${b.apellidos || ""} ${b.nombres || ""} ${b.dni || ""}`.toLowerCase();
        const matchCountA = words.filter(w => fullA.includes(w.toLowerCase())).length;
        const matchCountB = words.filter(w => fullB.includes(w.toLowerCase())).length;
        return matchCountB - matchCountA;
      });

      return { data: sorted.slice(0, 12) };
    }
  } catch (err: any) {
    return { error: err.message, data: [] };
  }
}

function parseFullNames(fullName: string) {
  const clean = fullName.trim();
  if (clean.includes(",")) {
    const parts = clean.split(",");
    return {
      apellidos: parts[0].trim(),
      nombres: parts.slice(1).join(" ").trim() || parts[0].trim()
    };
  }
  const words = clean.split(/\s+/).filter(Boolean);
  if (words.length <= 1) {
    return { apellidos: clean, nombres: clean };
  }
  if (words.length === 2) {
    return { nombres: words[0], apellidos: words[1] };
  }
  if (words.length === 3) {
    return { nombres: words[0], apellidos: `${words[1]} ${words[2]}` };
  }
  const mid = Math.floor(words.length / 2);
  return {
    nombres: words.slice(0, mid).join(" "),
    apellidos: words.slice(mid).join(" ")
  };
}

async function ensureCandidateInPadron(cand: { dni?: string; nombre?: string; cargo?: string; parentesco?: string }) {
  try {
    if (!cand || !cand.dni) return;
    const cleanDni = cand.dni.replace(/\D/g, "").slice(0, 8);
    if (cleanDni.length !== 8) return;

    const { data: existing } = await supabaseAdmin
      .from("apoderados")
      .select("id")
      .eq("dni", cleanDni)
      .maybeSingle();

    if (!existing) {
      const { nombres, apellidos } = parseFullNames(cand.nombre || "");
      const cargoNote = cand.cargo ? `Directivo APAFA (${cand.cargo})` : "Directivo APAFA";

      await supabaseAdmin.from("apoderados").insert({
        dni: cleanDni,
        nombres: nombres || "Apoderado",
        apellidos: apellidos || "Directivo",
        parentesco: cand.parentesco || "APODERADO",
        familia_id: `FAM-${cleanDni}`,
        hijos: cargoNote,
        nivel: "general",
        grado: "Directiva",
        seccion: "-",
        ya_voto: false
      });
    }
  } catch (err: any) {
    console.warn("Aviso en ensureCandidateInPadron:", err?.message || err);
  }
}

export async function registerManualApoderadoAction(params: {
  dni: string;
  nombreCompleto: string;
  cargo?: string;
  parentesco?: string;
}) {
  try {
    await ensureSuperAdmin();
    const rawDigits = params.dni.replace(/\D/g, "");
    const cleanDni = rawDigits.length === 7 ? rawDigits.padStart(8, "0") : rawDigits.slice(0, 8);
    if (cleanDni.length !== 8) {
      return { error: "El DNI debe tener 7 u 8 dígitos para habilitar su voto." };
    }

    const { data: existing, error: checkErr } = await supabaseAdmin
      .from("apoderados")
      .select("id, dni, nombres, apellidos, parentesco, familia_id")
      .eq("dni", cleanDni)
      .maybeSingle();

    if (existing) {
      return {
        success: true,
        apoderado: existing,
        alreadyExisted: true
      };
    }

    const { nombres, apellidos } = parseFullNames(params.nombreCompleto);
    const cargoNote = params.cargo ? `Directivo APAFA (${params.cargo})` : "Directivo APAFA";

    const newApoderado = {
      dni: cleanDni,
      nombres: nombres || "Apoderado",
      apellidos: apellidos || "Directivo",
      parentesco: params.parentesco || "APODERADO",
      familia_id: `FAM-${cleanDni}`,
      hijos: cargoNote,
      nivel: "general",
      grado: "Directiva",
      seccion: "-",
      ya_voto: false
    };

    const { data: inserted, error: insErr } = await supabaseAdmin
      .from("apoderados")
      .insert(newApoderado)
      .select()
      .single();

    if (insErr) throw insErr;

    return {
      success: true,
      apoderado: inserted,
      alreadyExisted: false
    };
  } catch (err: any) {
    return { error: err.message || "Error al registrar el apoderado en la base de datos." };
  }
}

export async function getApafaWorkspaceDataAction(workspace: "oficial" | "simulacro") {
  try {
    const isSimulacro = workspace === "simulacro";

    let query = supabaseAdmin
      .from("elecciones_apafa")
      .select("*")
      .is("snapshot_historico", null);

    if (isSimulacro) {
      query = query.ilike("titulo", "[PRUEBA]%");
    } else {
      query = query.not("titulo", "ilike", "[PRUEBA]%");
    }

    const { data: election, error: elecErr } = await query
      .order("creado_en", { ascending: false })
      .limit(1)
      .maybeSingle();

    if (elecErr && !elecErr.message.includes("does not exist")) {
      throw elecErr;
    }

    let parties: any[] = [];
    if (election?.id) {
      const { data: partiesData, error: partErr } = await supabaseAdmin
        .from("partidos_apafa")
        .select("*")
        .eq("eleccion_id", election.id)
        .order("creado_en", { ascending: true });

      if (partErr) throw partErr;
      parties = partiesData || [];
    }

    // Verificar si alguna elección de APAFA está activa actualmente
    const { data: activeElection } = await supabaseAdmin
      .from("elecciones_apafa")
      .select("id, titulo, esta_activa")
      .eq("esta_activa", true)
      .limit(1)
      .maybeSingle();

    const { data: cargos } = await getCargosApafaAction();

    return {
      success: true,
      election: election || null,
      parties,
      cargos: cargos || [],
      activeElection: activeElection || null
    };
  } catch (err: any) {
    return { error: err.message };
  }
}

export async function saveApafaElectionAction(electionData: {
  id?: string;
  titulo: string;
  fecha_votacion?: string;
  partidos: Array<{
    id?: string;
    nombre: string;
    numero_lista?: string;
    logo_url?: string;
    color?: string;
    candidatos?: any[];
  }>;
}) {
  try {
    await ensureSuperAdmin();

    let electionId = electionData.id;

    if (electionId) {
      const { error: updErr } = await supabaseAdmin
        .from("elecciones_apafa")
        .update({
          titulo: electionData.titulo,
          fecha_votacion: electionData.fecha_votacion || null
        })
        .eq("id", electionId);
      if (updErr) throw updErr;
    } else {
      const { data: newElec, error: insErr } = await supabaseAdmin
        .from("elecciones_apafa")
        .insert({
          titulo: electionData.titulo,
          fecha_votacion: electionData.fecha_votacion || null,
          esta_activa: false
        })
        .select()
        .single();
      if (insErr) throw insErr;
      electionId = newElec.id;
    }

    // Guardar o sincronizar partidos
    const currentPartyIds: string[] = [];

    for (const p of electionData.partidos) {
      const partyPayload: any = {
        eleccion_id: electionId,
        nombre: p.nombre,
        numero_lista: p.numero_lista || null,
        logo_url: p.logo_url || null,
        color: p.color || null,
        candidatos: p.candidatos || []
      };

      if (Array.isArray(p.candidatos)) {
        for (const cand of p.candidatos) {
          await ensureCandidateInPadron(cand);
        }
      }

      if (p.id && !p.id.startsWith("temp-")) {
        const { data: updated, error: updPErr } = await supabaseAdmin
          .from("partidos_apafa")
          .update(partyPayload)
          .eq("id", p.id)
          .select("id")
          .single();
        if (updPErr) throw updPErr;
        if (updated) currentPartyIds.push(updated.id);
      } else {
        const { data: inserted, error: insPErr } = await supabaseAdmin
          .from("partidos_apafa")
          .insert(partyPayload)
          .select("id")
          .single();
        if (insPErr) throw insPErr;
        if (inserted) currentPartyIds.push(inserted.id);
      }
    }

    // Sincronizar y eliminar partidos que ya no están en la lista
    const { data: existingParties } = await supabaseAdmin
      .from("partidos_apafa")
      .select("id")
      .eq("eleccion_id", electionId);

    const idsToDelete = (existingParties || [])
      .map(p => p.id)
      .filter(id => !currentPartyIds.includes(id));

    if (idsToDelete.length > 0) {
      const { error: delErr } = await supabaseAdmin
        .from("partidos_apafa")
        .delete()
        .in("id", idsToDelete);
      if (delErr) throw delErr;
    }

    return { success: true, electionId };
  } catch (err: any) {
    return { error: err.message };
  }
}

export async function saveSingleApafaPartyAction(params: {
  electionId?: string;
  electionTitle: string;
  fechaVotacion?: string;
  isSimulacro: boolean;
  party: {
    id?: string;
    nombre?: string;
    numero_lista?: string;
    logo_url?: string;
    color?: string;
    candidatos?: any[];
  };
}) {
  try {
    await ensureSuperAdmin();

    let electionId = params.electionId;

    if (!electionId) {
      // Buscar o crear la elección vigente (no archivada) del workspace
      let q = supabaseAdmin
        .from("elecciones_apafa")
        .select("id")
        .is("snapshot_historico", null);

      if (params.isSimulacro) {
        q = q.ilike("titulo", "[PRUEBA]%");
      } else {
        q = q.not("titulo", "ilike", "[PRUEBA]%");
      }

      const { data: existingElec } = await q
        .order("creado_en", { ascending: false })
        .limit(1)
        .maybeSingle();

      if (existingElec) {
        electionId = existingElec.id;
      } else {
        const finalTitle = params.isSimulacro && !params.electionTitle.startsWith("[PRUEBA]")
          ? `[PRUEBA] ${params.electionTitle}`
          : params.electionTitle;

        const { data: newElec, error: insErr } = await supabaseAdmin
          .from("elecciones_apafa")
          .insert({
            titulo: finalTitle,
            fecha_votacion: params.fechaVotacion || null,
            esta_activa: false
          })
          .select()
          .single();

        if (insErr) throw insErr;
        electionId = newElec.id;
      }
    }

    const party = params.party;
    const finalName = party.nombre?.trim() || (party.numero_lista ? `Lista ${party.numero_lista}` : "Nueva Lista");

    const partyPayload: any = {
      eleccion_id: electionId,
      nombre: finalName,
      numero_lista: party.numero_lista || null,
      logo_url: party.logo_url || null,
      color: party.color || "#d97706",
      candidatos: party.candidatos || []
    };

    let savedParty: any = null;

    if (Array.isArray(party.candidatos)) {
      for (const cand of party.candidatos) {
        await ensureCandidateInPadron(cand);
      }
    }

    if (party.id && !party.id.startsWith("temp-")) {
      const { data, error } = await supabaseAdmin
        .from("partidos_apafa")
        .update(partyPayload)
        .eq("id", party.id)
        .select()
        .single();
      if (error) throw error;
      savedParty = data;
    } else {
      const { data, error } = await supabaseAdmin
        .from("partidos_apafa")
        .insert(partyPayload)
        .select()
        .single();
      if (error) throw error;
      savedParty = data;
    }

    return { success: true, party: savedParty, electionId };
  } catch (err: any) {
    return { error: err.message || "Error al guardar la lista." };
  }
}

export async function deleteApafaPartyAction(partyId: string) {
  try {
    await ensureSuperAdmin();
    if (!partyId || partyId.startsWith("temp-")) {
      return { success: true };
    }
    const { error } = await supabaseAdmin
      .from("partidos_apafa")
      .delete()
      .eq("id", partyId);
    if (error) throw error;
    return { success: true };
  } catch (err: any) {
    return { error: err.message || "Error al eliminar la lista de APAFA." };
  }
}

export async function toggleApafaElectionStatusAction(
  electionId: string,
  isActive: boolean,
  snapshotData: any = null
) {
  try {
    await ensureSuperAdmin();

    if (isActive) {
      // Desactivar cualquier otra elección de APAFA previamente activa
      await supabaseAdmin
        .from("elecciones_apafa")
        .update({ esta_activa: false })
        .neq("id", electionId);

      // Si es una elección oficial sin votos propios aún, limpiar posibles marcas ya_voto de un simulacro previo
      const { data: targetElec } = await supabaseAdmin
        .from("elecciones_apafa")
        .select("titulo")
        .eq("id", electionId)
        .maybeSingle();

      const isSim = targetElec?.titulo?.startsWith("[PRUEBA]");
      if (!isSim) {
        const { count: existingVotesCount } = await supabaseAdmin
          .from("votos_apafa")
          .select("id", { count: "exact", head: true })
          .eq("eleccion_id", electionId);

        if ((existingVotesCount || 0) === 0) {
          await supabaseAdmin
            .from("apoderados")
            .update({ ya_voto: false, voto_emitido_por: null })
            .neq("id", "00000000-0000-0000-0000-000000000000");
        }
      }
    }

    const payload: any = { esta_activa: isActive };
    if (snapshotData !== null) {
      payload.snapshot_historico = snapshotData;
    }

    const { error } = await supabaseAdmin
      .from("elecciones_apafa")
      .update(payload)
      .eq("id", electionId);

    if (error) throw error;
    return { success: true };
  } catch (err: any) {
    return { error: err.message };
  }
}

export async function resetApafaVotesAction(electionId?: string, resetPadron: boolean = false) {
  try {
    await ensureSuperAdmin();

    if (electionId) {
      const { error: vErr } = await supabaseAdmin
        .from("votos_apafa")
        .delete()
        .eq("eleccion_id", electionId);
      if (vErr) throw vErr;
    } else {
      const { error: vErr } = await supabaseAdmin
        .from("votos_apafa")
        .delete()
        .neq("id", "00000000-0000-0000-0000-000000000000");
      if (vErr) throw vErr;
    }

    if (resetPadron) {
      const { error: pErr } = await supabaseAdmin
        .from("apoderados")
        .update({ ya_voto: false, voto_emitido_por: null })
        .neq("id", "00000000-0000-0000-0000-000000000000");
      if (pErr) throw pErr;
    }

    return { success: true };
  } catch (err: any) {
    return { error: err.message };
  }
}

export async function insertMockVotesApafaAction(votesChunk: any[]) {
  try {
    await ensureSuperAdmin();
    const { error } = await supabaseAdmin.from("votos_apafa").insert(votesChunk);
    if (error) throw error;
    return { success: true };
  } catch (err: any) {
    return { error: err.message };
  }
}

export async function generateMockVotesApafaAction(electionId: string, count: number = 40) {
  try {
    await ensureSuperAdmin();

    // 1. Obtener partidos de esta elección
    const { data: partiesData, error: partyErr } = await supabaseAdmin
      .from("partidos_apafa")
      .select("id")
      .eq("eleccion_id", electionId);

    if (partyErr) throw partyErr;
    const partyIds = (partiesData || []).map(p => p.id);

    // 2. Obtener todos los apoderados reales de la base de datos (con paginación)
    const apoderados = await fetchAllRows(
      "apoderados",
      "id, dni, nombres, apellidos, parentesco, familia_id, ya_voto, nivel, grado, seccion",
      undefined,
      "creado_en"
    );

    if (!apoderados || apoderados.length === 0) {
      throw new Error("No hay apoderados registrados en el padrón de APAFA. Sube primero el archivo Excel del Padrón.");
    }

    // 3. Agrupar por familia_id
    const familiasMap = new Map<string, any[]>();
    for (const a of apoderados) {
      if (!familiasMap.has(a.familia_id)) {
        familiasMap.set(a.familia_id, []);
      }
      familiasMap.get(a.familia_id)!.push(a);
    }

    // Filtrar familias que aún no han votado
    const familiasPendientes = Array.from(familiasMap.entries()).filter(([_, members]) => {
      return !members.some(m => m.ya_voto);
    });

    if (familiasPendientes.length === 0) {
      return { 
        success: false, 
        message: "Todas las familias del padrón de APAFA ya han votado en esta simulación. Utiliza 'Limpiar Votos' si deseas reiniciar la prueba." 
      };
    }

    // Tomar el lote de familias
    const familiasASeleccionar = familiasPendientes.slice(0, count);

    const mockVotes: any[] = [];
    const updatesPorFamilia: Array<{ familia_id: string; detalle: string }> = [];

    for (const [famId, members] of familiasASeleccionar) {
      const chosenParent = members[Math.floor(Math.random() * members.length)];
      
      // Decidir voto (10% en blanco / nulo, 90% a algún partido registrado)
      const isBlank = Math.random() < 0.1 || partyIds.length === 0;
      const randomPartyId = isBlank ? null : partyIds[Math.floor(Math.random() * partyIds.length)];

      mockVotes.push({
        eleccion_id: electionId,
        partido_id: randomPartyId,
        familia_id: famId,
        nivel_votante: chosenParent.nivel || "secundaria",
        grado_votante: chosenParent.grado || "1°",
        seccion_votante: chosenParent.seccion || "A"
      });

      updatesPorFamilia.push({
        familia_id: famId,
        detalle: `Votó (Simulacro) ${chosenParent.parentesco || 'Apoderado'}: ${chosenParent.apellidos}, ${chosenParent.nombres} (DNI ${chosenParent.dni})`
      });
    }

    // 4. Insertar votos en votos_apafa
    const { error: insVotesErr } = await supabaseAdmin
      .from("votos_apafa")
      .insert(mockVotes);

    if (insVotesErr) throw insVotesErr;

    // 5. Actualizar ya_voto y detalle en apoderados por cada familia seleccionada
    for (const item of updatesPorFamilia) {
      await supabaseAdmin
        .from("apoderados")
        .update({
          ya_voto: true,
          voto_emitido_por: item.detalle
        })
        .eq("familia_id", item.familia_id);
    }

    return { 
      success: true, 
      votosGenerados: mockVotes.length,
      familiasRestantes: familiasPendientes.length - mockVotes.length
    };
  } catch (err: any) {
    return { error: err.message };
  }
}

export async function deleteApafaElectionAction(electionId?: string) {
  try {
    await ensureSuperAdmin();
    if (electionId) {
      const { error } = await supabaseAdmin
        .from("elecciones_apafa")
        .delete()
        .eq("id", electionId);
      if (error) throw error;
    } else {
      const { error } = await supabaseAdmin
        .from("elecciones_apafa")
        .delete()
        .ilike("titulo", "[PRUEBA]%")
        .eq("esta_activa", false)
        .not("snapshot_historico", "is", null);
      if (error) throw error;
    }
    return { success: true };
  } catch (err: any) {
    return { error: err.message };
  }
}

export async function archiveApafaElectionAction(electionId: string) {
  try {
    await ensureSuperAdmin();
    if (!electionId) {
      return { error: "No se proporcionó el identificador de la elección de APAFA." };
    }

    // 1. Obtener las listas y candidatos de esta elección para guardarlos en el snapshot
    const { data: partiesData, error: partErr } = await supabaseAdmin
      .from("partidos_apafa")
      .select("id, nombre, numero_lista, logo_url, color, candidatos")
      .eq("eleccion_id", electionId)
      .order("creado_en", { ascending: true });

    if (partErr) throw partErr;

    // 2. Obtener votos emitidos y padrón actual para capturar estadísticas reales antes de vaciar apoderados
    const votes = await fetchAllRows(
      "votos_apafa",
      "id, partido_id, familia_id, nivel_votante, grado_votante, seccion_votante",
      q => q.eq("eleccion_id", electionId)
    );

    const apoderados = await fetchAllRows(
      "apoderados",
      "id, dni, familia_id, ya_voto, voto_emitido_por"
    );

    const { totalFamilias, familiasVotaron } = await reconcileFamiliesWithVotes(
      apoderados,
      votes,
      false
    );

    const totalVotes = votes.length;
    const validVotes = votes.filter((v: any) => v.partido_id !== null).length;
    const blankVotes = totalVotes - validVotes;

    const partiesWithStats = (partiesData || []).map((p: any) => {
      const pVotes = votes.filter((v: any) => v.partido_id === p.id).length;
      return {
        ...p,
        votos: pVotes,
        porcentaje: totalVotes > 0 ? (pVotes / totalVotes) * 100 : 0
      };
    });

    const snapshotPayload = {
      archived: true,
      archived_at: new Date().toISOString(),
      parties: partiesWithStats,
      blankVotes,
      validVotes,
      totalVotes,
      stats: {
        totalApoderados: apoderados.length,
        totalFamilias,
        familiasVotaron,
        totalVotosEmitidos: totalVotes,
        porcentajeParticipacion: totalFamilias > 0 ? (familiasVotaron / totalFamilias) * 100 : 0
      }
    };

    // 3. Cerrar definitivamente la elección y guardar el snapshot histórico
    const { error: updErr } = await supabaseAdmin
      .from("elecciones_apafa")
      .update({
        esta_activa: false,
        snapshot_historico: snapshotPayload
      })
      .eq("id", electionId);

    if (updErr) throw updErr;

    // 4. Vaciar por completo el padrón de apoderados para dejarlo limpio para el siguiente proceso
    const { error: delErr } = await supabaseAdmin
      .from("apoderados")
      .delete()
      .neq("id", "00000000-0000-0000-0000-000000000000");

    if (delErr) throw delErr;

    return {
      success: true,
      archivedParties: (partiesData || []).length,
      totalVotos: votes.length,
      clearedApoderados: apoderados.length
    };
  } catch (err: any) {
    return { error: err.message || "Error al archivar la elección de APAFA." };
  }
}

export async function getHistoricalApafaElectionsAction() {
  try {
    const { data, error } = await supabaseAdmin
      .from("elecciones_apafa")
      .select("id, titulo, fecha_votacion, creado_en, snapshot_historico")
      .eq("esta_activa", false)
      .not("snapshot_historico", "is", null)
      .order("creado_en", { ascending: false });

    if (error) {
      if (error.message.includes("does not exist")) return { data: [] };
      throw error;
    }

    return { data: data || [] };
  } catch (err: any) {
    return { error: err.message, data: [] };
  }
}

export async function getHistoricalApafaResultsAction(eleccionId: string) {
  try {
    if (!eleccionId) return { error: "ID de elección no proporcionado." };

    const { data: elecData, error: elecErr } = await supabaseAdmin
      .from("elecciones_apafa")
      .select("id, titulo, fecha_votacion, creado_en, snapshot_historico")
      .eq("id", eleccionId)
      .single();

    if (elecErr) throw elecErr;

    const votes = await fetchAllRows(
      "votos_apafa",
      "id, partido_id, nivel_votante, grado_votante, seccion_votante",
      q => q.eq("eleccion_id", eleccionId)
    );

    const rawSnap = typeof elecData?.snapshot_historico === "string"
      ? JSON.parse(elecData.snapshot_historico)
      : elecData?.snapshot_historico;

    let partiesSnapshot: any[] = [];
    let snapshotStats: any = null;
    let snapshotBlankVotes = 0;
    let snapshotTotalVotes = 0;

    if (Array.isArray(rawSnap)) {
      partiesSnapshot = rawSnap;
    } else if (rawSnap && typeof rawSnap === "object") {
      partiesSnapshot = Array.isArray(rawSnap.parties) ? rawSnap.parties : [];
      snapshotStats = rawSnap.stats || null;
      snapshotBlankVotes = Number(rawSnap.blankVotes || 0);
      snapshotTotalVotes = Number(rawSnap.totalVotes || snapshotStats?.totalVotosEmitidos || 0);
    }

    if (partiesSnapshot.length === 0) {
      const { data: fallbackParties } = await supabaseAdmin
        .from("partidos_apafa")
        .select("id, nombre, numero_lista, logo_url, color, candidatos")
        .eq("eleccion_id", eleccionId)
        .order("creado_en", { ascending: true });
      partiesSnapshot = fallbackParties || [];
    }

    const useLiveVotes = votes.length > 0 || snapshotTotalVotes === 0;
    const totalVotes = useLiveVotes ? votes.length : snapshotTotalVotes;
    const blankVotes = useLiveVotes
      ? votes.filter(v => v.partido_id !== null ? false : true).length
      : snapshotBlankVotes;

    const results = partiesSnapshot.map((p: any) => {
      const pVotes = useLiveVotes
        ? votes.filter(v => v.partido_id === p.id).length
        : Number(p.votos || 0);
      return {
        ...p,
        votos: pVotes,
        porcentaje: totalVotes > 0 ? (pVotes / totalVotes) * 100 : 0
      };
    });

    results.sort((a: any, b: any) => b.votos - a.votos);

    if (blankVotes > 0) {
      results.push({
        id: "blanco",
        nombre: "Votos en Blanco",
        logo_url: null,
        votos: blankVotes,
        porcentaje: totalVotes > 0 ? (blankVotes / totalVotes) * 100 : 0,
        candidatos: []
      });
    }

    return {
      success: true,
      election: elecData,
      results,
      rawVotes: votes,
      stats: snapshotStats
    };
  } catch (err: any) {
    return { error: err.message || "Error al obtener resultados históricos de APAFA." };
  }
}

// -------------------------------------------------------------
// 3. GESTIÓN DEL PADRÓN DE APODERADOS (CARGA MASIVA Y FILTROS)
// -------------------------------------------------------------

export async function uploadPadronApafaAction(apoderadosList: any[]) {
  try {
    await ensureSuperAdmin();

    if (!apoderadosList || apoderadosList.length === 0) {
      throw new Error("No hay registros de apoderados válidos para cargar.");
    }

    // 1. Obtener el historial de votos desde apoderados y votos_apafa (paginando para superar límite de 1000 filas)
    const votedDnis = new Set<string>();
    const votedFamIds = new Set<string>();
    const votedInfoByKey = new Map<string, string>();

    try {
      const existingApoderados = await fetchAllRows(
        "apoderados",
        "id, dni, familia_id, ya_voto, voto_emitido_por"
      );

      for (const item of existingApoderados) {
        if (!item.ya_voto) continue;
        const cleanDniVal = normalizeDni8(item.dni);
        const info = item.voto_emitido_por || "Voto de familia ya emitido";

        if (cleanDniVal) {
          votedDnis.add(cleanDniVal);
          votedInfoByKey.set(cleanDniVal, info);
        }
        if (item.familia_id) {
          votedFamIds.add(item.familia_id);
          votedInfoByKey.set(item.familia_id, info);
        }
        const match = item.voto_emitido_por?.match(/DNI\s*([0-9]{7,9})/i);
        if (match && match[1]) {
          const specificVoterDni = normalizeDni8(match[1]);
          votedDnis.add(specificVoterDni);
          votedInfoByKey.set(specificVoterDni, item.voto_emitido_por);
        }
      }

      const { data: activeElection } = await supabaseAdmin
        .from("elecciones_apafa")
        .select("id")
        .is("snapshot_historico", null)
        .order("esta_activa", { ascending: false })
        .order("creado_en", { ascending: false })
        .limit(1)
        .maybeSingle();

      if (activeElection?.id) {
        const activeVotes = await fetchAllRows(
          "votos_apafa",
          "id, familia_id",
          q => q.eq("eleccion_id", activeElection.id)
        );
        const { votedFamiliaIds, votedDniTokens } = buildVotedLookups(activeVotes);
        for (const fId of votedFamiliaIds) {
          votedFamIds.add(fId);
          if (!votedInfoByKey.has(fId)) votedInfoByKey.set(fId, "Voto registrado en urna");
        }
        for (const d of votedDniTokens) {
          votedDnis.add(d);
          if (!votedInfoByKey.has(d)) votedInfoByKey.set(d, "Voto registrado en urna");
        }
      }
    } catch (e) {
      console.warn("Aviso al consultar apoderados existentes:", e);
    }

    // Indexar todos los DNIs que conforman cada familia en la nueva importación
    const incomingDnisByFamilia = new Map<string, string[]>();
    for (const ap of apoderadosList) {
      const famId = (ap.familia_id || "").trim();
      const dniNorm = normalizeDni8(ap.dni);
      if (!famId) continue;
      if (!incomingDnisByFamilia.has(famId)) {
        incomingDnisByFamilia.set(famId, []);
      }
      if (dniNorm) incomingDnisByFamilia.get(famId)!.push(dniNorm);
    }

    // 2. Procesar cada apoderado preservando el voto si la familia o cualquiera de sus integrantes ya votó
    const mergedList = apoderadosList.map(ap => {
      const famId = (ap.familia_id || "").trim();
      const rawFamTokens = famId
        .replace(/^FAM-/i, "")
        .split("_")
        .map((d: string) => normalizeDni8(d))
        .filter(Boolean);
      const memberDnis = incomingDnisByFamilia.get(famId) || [];
      const candidateDnis = Array.from(new Set([...memberDnis, ...rawFamTokens]));

      const matchedDni = candidateDnis.find((d: string) => votedDnis.has(d));
      const hasVoted = Boolean(matchedDni || (famId && votedFamIds.has(famId)));
      const voteInfo = hasVoted
        ? ((matchedDni && votedInfoByKey.get(matchedDni)) || votedInfoByKey.get(famId) || "Voto de familia ya emitido")
        : null;

      return {
        dni: ap.dni,
        nombres: ap.nombres,
        apellidos: ap.apellidos,
        parentesco: ap.parentesco,
        familia_id: ap.familia_id,
        hijos: ap.hijos,
        grado: ap.grado,
        seccion: ap.seccion,
        nivel: ap.nivel,
        ya_voto: hasVoted,
        voto_emitido_por: voteInfo,
      };
    });

    // 3. Upsert por lotes de 500 para evitar sobrecarga en la consulta HTTP
    const chunkSize = 500;
    let insertedCount = 0;

    for (let i = 0; i < mergedList.length; i += chunkSize) {
      const chunk = mergedList.slice(i, i + chunkSize);
      const { error } = await supabaseAdmin
        .from("apoderados")
        .upsert(chunk, { onConflict: "dni" });

      if (error) throw error;
      insertedCount += chunk.length;
    }

    return { success: true, count: insertedCount };
  } catch (err: any) {
    return { error: err.message || "Error al cargar el padrón de apoderados." };
  }
}

export async function getPadronApafaAction(params: {
  search?: string;
  nivel?: string;
  grado?: string;
  seccion?: string;
  page?: number;
  pageSize?: number;
}) {
  try {
    const page = params.page || 1;
    const pageSize = params.pageSize || 15;
    const from = (page - 1) * pageSize;
    const to = from + pageSize - 1;

    let query = supabaseAdmin
      .from("apoderados")
      .select("*", { count: "exact" });

    if (params.search && params.search.trim()) {
      const rawQ = params.search.trim();
      const cleanDigits = rawQ.replace(/\D/g, "");
      const padded = cleanDigits.length >= 7 ? cleanDigits.padStart(8, "0") : "";
      if (padded && padded !== rawQ) {
        query = query.or(`dni.ilike.%${rawQ}%,dni.ilike.%${padded}%,nombres.ilike.%${rawQ}%,apellidos.ilike.%${rawQ}%,hijos.ilike.%${rawQ}%`);
      } else {
        query = query.or(`dni.ilike.%${rawQ}%,nombres.ilike.%${rawQ}%,apellidos.ilike.%${rawQ}%,hijos.ilike.%${rawQ}%`);
      }
    }

    if (params.nivel && params.nivel !== "todos") {
      const niv = params.nivel.toLowerCase();
      if (niv === "primaria" || niv === "secundaria") {
        query = query.or(`nivel.eq.${niv},nivel.eq.mixto`);
      } else {
        query = query.eq("nivel", niv);
      }
    }

    if (params.grado && params.grado !== "todos") {
      query = query.ilike("grado", `%${params.grado}%`);
    }

    if (params.seccion && params.seccion !== "todos") {
      query = query.ilike("seccion", `%${params.seccion.toUpperCase()}%`);
    }

    query = query
      .order("apellidos", { ascending: true })
      .range(from, to);

    const { data, count, error } = await query;
    if (error) throw error;

    return {
      data: data || [],
      totalCount: count || 0,
      page,
      pageSize,
      totalPages: Math.ceil((count || 0) / pageSize)
    };
  } catch (err: any) {
    return { error: err.message };
  }
}

export async function getAllApoderadosForExportAction(workspace: "oficial" | "simulacro" = "oficial") {
  try {
    await ensureSuperAdmin();

    const allApoderados = await fetchAllRows(
      "apoderados",
      "id, dni, nombres, apellidos, parentesco, familia_id, hijos, nivel, grado, seccion, ya_voto, voto_emitido_por"
    );

    const isSimulacro = workspace === "simulacro";
    let elecQuery = supabaseAdmin
      .from("elecciones_apafa")
      .select("id")
      .is("snapshot_historico", null);

    if (isSimulacro) {
      elecQuery = elecQuery.ilike("titulo", "[PRUEBA]%");
    } else {
      elecQuery = elecQuery.not("titulo", "ilike", "[PRUEBA]%");
    }

    let { data: currentElection } = await elecQuery
      .order("esta_activa", { ascending: false })
      .order("creado_en", { ascending: false })
      .limit(1)
      .maybeSingle();

    if (!currentElection && !isSimulacro) {
      const { data: activeFallback } = await supabaseAdmin
        .from("elecciones_apafa")
        .select("id")
        .eq("esta_activa", true)
        .is("snapshot_historico", null)
        .limit(1)
        .maybeSingle();
      currentElection = activeFallback;
    }

    if (currentElection?.id && allApoderados.length > 0) {
      const votes = await fetchAllRows(
        "votos_apafa",
        "id, familia_id",
        q => q.eq("eleccion_id", currentElection.id)
      );
      await reconcileFamiliesWithVotes(allApoderados, votes, true);
    }

    return { success: true, data: allApoderados };
  } catch (err: any) {
    return { error: err.message || "Error al obtener el padrón de apoderados para exportar." };
  }
}

export async function getFamilyDetailsAction(familiaId: string) {
  try {
    if (!familiaId) return { error: "ID de familia no proporcionado.", members: [] };
    const { data, error } = await supabaseAdmin
      .from("apoderados")
      .select("id, dni, nombres, apellidos, parentesco, familia_id, hijos, nivel, grado, seccion, ya_voto, voto_emitido_por")
      .eq("familia_id", familiaId)
      .order("parentesco", { ascending: true });

    if (error) throw error;
    return { success: true, members: data || [] };
  } catch (err: any) {
    return { error: err.message || "Error al obtener datos de la familia.", members: [] };
  }
}

export async function saveFamilyApoderadosAction(params: {
  familiaId?: string;
  hijos: string;
  nivel: string;
  grado: string;
  seccion: string;
  padre?: {
    id?: string;
    dni: string;
    nombres: string;
    apellidos: string;
    parentesco?: string;
  } | null;
  madre?: {
    id?: string;
    dni: string;
    nombres: string;
    apellidos: string;
    parentesco?: string;
  } | null;
  deletedMemberIds?: string[];
}) {
  try {
    await ensureSuperAdmin();

    const cleanHijos = (params.hijos || "").trim();
    if (!cleanHijos) {
      return { error: "Debe ingresar los apellidos y nombres del estudiante o hijos representados." };
    }

    const cleanNivel = (params.nivel || "primaria").toLowerCase().trim();
    const cleanGrado = (params.grado || "").trim();
    const cleanSeccion = (params.seccion || "").toUpperCase().trim();

    const rawDniPadre = params.padre?.dni ? params.padre.dni.replace(/\D/g, "") : "";
    const cleanDniPadre = rawDniPadre.length === 7 ? rawDniPadre.padStart(8, "0") : rawDniPadre.slice(0, 8);

    const rawDniMadre = params.madre?.dni ? params.madre.dni.replace(/\D/g, "") : "";
    const cleanDniMadre = rawDniMadre.length === 7 ? rawDniMadre.padStart(8, "0") : rawDniMadre.slice(0, 8);

    const hasPadre = Boolean(cleanDniPadre && params.padre?.nombres?.trim() && params.padre?.apellidos?.trim());
    const hasMadre = Boolean(cleanDniMadre && params.madre?.nombres?.trim() && params.madre?.apellidos?.trim());

    if (!hasPadre && !hasMadre) {
      return { error: "Debe completar los datos (DNI de 7 u 8 dígitos, nombres y apellidos) de al menos un apoderado (Padre o Madre)." };
    }

    if (hasPadre && cleanDniPadre.length !== 8) {
      return { error: "El DNI del padre debe tener 7 u 8 dígitos numéricos." };
    }

    if (hasMadre && cleanDniMadre.length !== 8) {
      return { error: "El DNI de la madre debe tener 7 u 8 dígitos numéricos." };
    }

    if (hasPadre && hasMadre && cleanDniPadre === cleanDniMadre) {
      return { error: "El DNI del padre y de la madre no pueden ser iguales." };
    }

    // Determinar familia_id canónico
    let targetFamiliaId = params.familiaId?.trim() || "";
    if (!targetFamiliaId) {
      targetFamiliaId = `FAM-${cleanDniPadre || cleanDniMadre}`;
    }

    // 1. Procesar Padre
    if (hasPadre && params.padre) {
      const padrePayload = {
        dni: cleanDniPadre,
        nombres: params.padre.nombres.trim().toUpperCase(),
        apellidos: params.padre.apellidos.trim().toUpperCase(),
        parentesco: params.padre.parentesco || "PADRE",
        familia_id: targetFamiliaId,
        hijos: cleanHijos,
        nivel: cleanNivel,
        grado: cleanGrado,
        seccion: cleanSeccion
      };

      const { data: existingPadre } = await supabaseAdmin
        .from("apoderados")
        .select("id, ya_voto")
        .eq("dni", cleanDniPadre)
        .maybeSingle();

      if (existingPadre || params.padre.id) {
        const updateId = params.padre.id || existingPadre?.id;
        const { error: updErr } = await supabaseAdmin
          .from("apoderados")
          .update(padrePayload)
          .eq("id", updateId);
        if (updErr) throw updErr;
      } else {
        const { error: insErr } = await supabaseAdmin
          .from("apoderados")
          .insert({
            ...padrePayload,
            ya_voto: false
          });
        if (insErr) throw insErr;
      }
    }

    // 2. Procesar Madre
    if (hasMadre && params.madre) {
      const madrePayload = {
        dni: cleanDniMadre,
        nombres: params.madre.nombres.trim().toUpperCase(),
        apellidos: params.madre.apellidos.trim().toUpperCase(),
        parentesco: params.madre.parentesco || "MADRE",
        familia_id: targetFamiliaId,
        hijos: cleanHijos,
        nivel: cleanNivel,
        grado: cleanGrado,
        seccion: cleanSeccion
      };

      const { data: existingMadre } = await supabaseAdmin
        .from("apoderados")
        .select("id, ya_voto")
        .eq("dni", cleanDniMadre)
        .maybeSingle();

      if (existingMadre || params.madre.id) {
        const updateId = params.madre.id || existingMadre?.id;
        const { error: updErr } = await supabaseAdmin
          .from("apoderados")
          .update(madrePayload)
          .eq("id", updateId);
        if (updErr) throw updErr;
      } else {
        const { error: insErr } = await supabaseAdmin
          .from("apoderados")
          .insert({
            ...madrePayload,
            ya_voto: false
          });
        if (insErr) throw insErr;
      }
    }

    // 3. Sincronizar hijos, grado, sección y nivel en todos los integrantes de esta familia
    await supabaseAdmin
      .from("apoderados")
      .update({
        hijos: cleanHijos,
        nivel: cleanNivel,
        grado: cleanGrado,
        seccion: cleanSeccion
      })
      .eq("familia_id", targetFamiliaId);

    // 4. Si se eliminó algún miembro explícitamente durante la edición
    if (params.deletedMemberIds && params.deletedMemberIds.length > 0) {
      await supabaseAdmin
        .from("apoderados")
        .delete()
        .in("id", params.deletedMemberIds);
    }

    return { success: true, familiaId: targetFamiliaId };
  } catch (err: any) {
    return { error: err.message || "Error al guardar los datos de la familia en el padrón." };
  }
}

export async function deleteApoderadoAction(apoderadoId: string) {
  try {
    await ensureSuperAdmin();
    if (!apoderadoId) return { error: "ID no proporcionado." };
    const { error } = await supabaseAdmin
      .from("apoderados")
      .delete()
      .eq("id", apoderadoId);
    if (error) throw error;
    return { success: true };
  } catch (err: any) {
    return { error: err.message || "Error al eliminar apoderado." };
  }
}

export async function getProgresoApafaDataAction(workspace: "oficial" | "simulacro" = "oficial") {
  try {
    const isSimulacro = workspace === "simulacro";

    // 1. Buscar la elección vigente (activa o pausada) que aún NO haya sido archivada
    let elecQuery = supabaseAdmin
      .from("elecciones_apafa")
      .select("*")
      .is("snapshot_historico", null);

    if (isSimulacro) {
      elecQuery = elecQuery.ilike("titulo", "[PRUEBA]%");
    } else {
      elecQuery = elecQuery.not("titulo", "ilike", "[PRUEBA]%");
    }

    let { data: election, error: elecErr } = await elecQuery
      .order("esta_activa", { ascending: false })
      .order("creado_en", { ascending: false })
      .limit(1)
      .maybeSingle();

    if (elecErr && !elecErr.message.includes("does not exist")) throw elecErr;

    // Si está en vista oficial y hay un simulacro actualmente activo, mostrar el simulacro en curso
    if (!election && !isSimulacro) {
      const { data: activeSimulacro, error: simErr } = await supabaseAdmin
        .from("elecciones_apafa")
        .select("*")
        .eq("esta_activa", true)
        .is("snapshot_historico", null)
        .limit(1)
        .maybeSingle();

      if (simErr && !simErr.message.includes("does not exist")) throw simErr;
      if (activeSimulacro) election = activeSimulacro;
    }

    if (!election) {
      return { success: false, message: "No hay ningún proceso de votación de APAFA pendiente ni en curso." };
    }

    // 2. Obtener partidos de APAFA
    const { data: parties } = await supabaseAdmin
      .from("partidos_apafa")
      .select("id, nombre, numero_lista, logo_url, color")
      .eq("eleccion_id", election.id)
      .order("creado_en", { ascending: true });

    // 3. Obtener TODOS los votos emitidos (con paginación)
    const votes = await fetchAllRows(
      "votos_apafa",
      "id, partido_id, familia_id, nivel_votante, grado_votante, seccion_votante",
      q => q.eq("eleccion_id", election.id)
    );

    // 4. Obtener TODO el padrón de apoderados (paginando para evitar el límite de 1000 filas de Supabase)
    const apoderados = await fetchAllRows(
      "apoderados",
      "id, dni, familia_id, ya_voto, voto_emitido_por, nivel, grado, seccion"
    );

    const totalApoderados = apoderados.length;

    // 5. Consolidar familias únicas y sincronizar en BD cualquier familia con voto en votos_apafa cuyo ya_voto quedó en false
    const { totalFamilias, familiasVotaron } = await reconcileFamiliesWithVotes(
      apoderados,
      votes,
      true
    );

    return {
      success: true,
      election,
      parties: parties || [],
      votes,
      stats: {
        totalApoderados,
        totalFamilias,
        familiasVotaron,
        porcentajeParticipacion: totalFamilias > 0 ? (familiasVotaron / totalFamilias) * 100 : 0,
        totalVotosEmitidos: votes.length
      }
    };
  } catch (err: any) {
    return { error: err.message };
  }
}

// -------------------------------------------------------------
// 4. CONFIGURACIÓN GLOBAL DEL MODO DE VOTACIÓN DEL SISTEMA
// -------------------------------------------------------------

export async function getSystemVotingModeAction(): Promise<{ modo: "escolar" | "apafa" }> {
  try {
    // 1. Intentar leer desde cookies primero para SSR ultrarrápido y persistencia local
    try {
      const cookieStore = await cookies();
      const cookieMode = cookieStore.get("public_voting_mode")?.value;
      if (cookieMode === "apafa" || cookieMode === "escolar") {
        return { modo: cookieMode };
      }
    } catch (e) {
      // Ignorar si cookies() no está disponible en este contexto
    }

    // 2. Consultar tabla de configuración en Supabase
    try {
      const { data, error } = await supabaseAdmin
        .from("configuracion_sistema")
        .select("valor")
        .eq("clave", "modo_votacion")
        .maybeSingle();

      if (!error && data?.valor) {
        if (data.valor === "apafa" || data.valor === "escolar") {
          return { modo: data.valor };
        }
      }
    } catch (e) {
      // Si la tabla configuracion_sistema no existe aún en schema cache, continuar
    }

    // 3. Fallback: inferir por elección de APAFA activa
    try {
      const { data: apafaActive } = await supabaseAdmin
        .from("elecciones_apafa")
        .select("id")
        .eq("esta_activa", true)
        .limit(1)
        .maybeSingle();

      if (apafaActive) {
        return { modo: "apafa" };
      }
    } catch (e) {
      // Ignorar
    }

    return { modo: "escolar" };
  } catch (err: any) {
    return { modo: "escolar" };
  }
}

export async function setSystemVotingModeAction(modo: "escolar" | "apafa") {
  try {
    await ensureSuperAdmin();

    // 1. Guardar SIEMPRE en cookies de inmediato (garantiza que el navegador actual y SSR funcionen sin fallar)
    try {
      const cookieStore = await cookies();
      cookieStore.set("public_voting_mode", modo, {
        path: "/",
        maxAge: 60 * 60 * 24 * 365, // 1 año
        sameSite: "lax",
      });
    } catch (cookieErr) {
      console.warn("Aviso al guardar cookie public_voting_mode:", cookieErr);
    }

    // 2. Intentar guardar en la tabla configuracion_sistema de Supabase
    let tableMissing = false;
    try {
      const { error } = await supabaseAdmin
        .from("configuracion_sistema")
        .upsert({
          clave: "modo_votacion",
          valor: modo,
          actualizado_en: new Date().toISOString()
        }, { onConflict: "clave" });

      if (error) {
        // Verificar si es porque la tabla no existe en el schema cache de PostgREST
        if (
          error.message?.includes("schema cache") || 
          error.message?.includes("does not exist") || 
          error.code === "42P01" ||
          error.code === "PGRST205"
        ) {
          tableMissing = true;
        } else {
          throw error;
        }
      }
    } catch (dbErr: any) {
      tableMissing = true;
    }

    return { success: true, modo, tableMissing };
  } catch (err: any) {
    return { error: err.message || "Error al actualizar el modo de votación del sistema." };
  }
}

