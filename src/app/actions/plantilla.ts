"use server";

import { supabaseAdmin } from "@/lib/supabaseAdmin";
import { getAdminSession } from "@/lib/auth";

async function ensureSuperAdmin() {
  const session = await getAdminSession();
  if (!session || session.rol !== "superadmin") {
    throw new Error("No tienes permisos de superadmin para realizar esta acción.");
  }
}

// 1. Delete testing elections
export async function deleteElectionAction(electionId?: string) {
  try {
    await ensureSuperAdmin();
    if (electionId) {
      const { error } = await supabaseAdmin.from("elecciones").delete().eq("id", electionId);
      if (error) throw error;
    } else {
      // Delete all inactive PRUEBA elections
      const { error } = await supabaseAdmin.from("elecciones").delete().ilike("titulo", "[PRUEBA]%").eq("esta_activa", false);
      if (error) throw error;
    }
    return { success: true };
  } catch (err: any) {
    return { error: err.message };
  }
}

// 2. Update election status and snapshot
export async function updateElectionStatusAction(electionId: string, isActive: boolean, snapshotData: any = null) {
  try {
    await ensureSuperAdmin();
    const updatePayload: any = { esta_activa: isActive };
    if (snapshotData !== null) {
      updatePayload.snapshot_historico = snapshotData;
    }

    if (isActive) {
      const { data: targetElec } = await supabaseAdmin
        .from("elecciones")
        .select("titulo")
        .eq("id", electionId)
        .maybeSingle();

      const isSimulacro = targetElec?.titulo?.startsWith("[PRUEBA]");
      if (!isSimulacro) {
        const { count: existingVotesCount } = await supabaseAdmin
          .from("votos")
          .select("id", { count: "exact", head: true })
          .eq("eleccion_id", electionId);

        if ((existingVotesCount || 0) === 0) {
          await supabaseAdmin
            .from("estudiantes")
            .update({ ya_voto: false })
            .neq("id", "00000000-0000-0000-0000-000000000000");
        }
      }
    }

    const { error } = await supabaseAdmin.from("elecciones").update(updatePayload).eq("id", electionId);
    if (error) throw error;
    return { success: true };
  } catch (err: any) {
    return { error: err.message };
  }
}

// 3. Delete a party
export async function deletePartyAction(partyId: string) {
  try {
    await ensureSuperAdmin();
    const { error } = await supabaseAdmin.from("partidos").delete().eq("id", partyId);
    if (error) throw error;
    return { success: true };
  } catch (err: any) {
    return { error: err.message };
  }
}

// 4. Reset or set students ya_voto status
export async function updateStudentsVoteStatusAction(yaVoto: boolean) {
  try {
    await ensureSuperAdmin();
    if (yaVoto) {
      // Set to true (excluding admins/superadmins)
      const { error } = await supabaseAdmin.from("estudiantes").update({ ya_voto: true }).neq("rol", "superadmin").neq("rol", "administrador");
      if (error) throw error;
    } else {
      // Set to false for everyone except ghost user "0000..."
      const { error } = await supabaseAdmin.from("estudiantes").update({ ya_voto: false }).neq("id", "00000000-0000-0000-0000-000000000000");
      if (error) throw error;
    }
    return { success: true };
  } catch (err: any) {
    return { error: err.message };
  }
}

// 5. Delete votes by election ID
export async function deleteVotesByElectionAction(electionId: string) {
  try {
    await ensureSuperAdmin();
    const { error } = await supabaseAdmin.from("votos").delete().eq("eleccion_id", electionId);
    if (error) throw error;
    return { success: true };
  } catch (err: any) {
    return { error: err.message };
  }
}

// 6. Insert mock votes in chunks
export async function insertMockVotesAction(votesChunk: any[]) {
  try {
    await ensureSuperAdmin();
    const { error } = await supabaseAdmin.from("votos").insert(votesChunk);
    if (error) throw error;
    return { success: true };
  } catch (err: any) {
    return { error: err.message };
  }
}

// 7. Insert new election
export async function insertElectionAction(titulo: string) {
  try {
    await ensureSuperAdmin();
    const { data, error } = await supabaseAdmin
      .from("elecciones")
      .insert({ titulo, esta_activa: false })
      .select()
      .single();
    if (error) throw error;
    return { success: true, data };
  } catch (err: any) {
    return { error: err.message };
  }
}

// 8. Upsert party (insert or update)
export async function upsertPartyAction(partyData: any, partyId?: string) {
  try {
    await ensureSuperAdmin();
    let result;
    if (partyId) {
      const { data, error } = await supabaseAdmin
        .from("partidos")
        .update(partyData)
        .eq("id", partyId)
        .select()
        .single();
      if (error) throw error;
      result = data;
    } else {
      const { data, error } = await supabaseAdmin
        .from("partidos")
        .insert(partyData)
        .select()
        .single();
      if (error) throw error;
      result = data;
    }
    return { success: true, data: result };
  } catch (err: any) {
    return { error: err.message };
  }
}

// 9. Update election data
export async function updateElectionDataAction(electionId: string, updateData: any) {
  try {
    await ensureSuperAdmin();
    const { error } = await supabaseAdmin.from("elecciones").update(updateData).eq("id", electionId);
    if (error) throw error;
    return { success: true };
  } catch (err: any) {
    return { error: err.message };
  }
}

// 10. Update party candidates
export async function updatePartyCandidatesAction(partyId: string, relationalInserts: any[]) {
  try {
    await ensureSuperAdmin();
    const { error: deleteErr } = await supabaseAdmin.from("partido_candidatos").delete().eq("partido_id", partyId);
    if (deleteErr) throw deleteErr;

    if (relationalInserts.length > 0) {
      const { error: insertErr } = await supabaseAdmin.from("partido_candidatos").insert(relationalInserts);
      if (insertErr) throw insertErr;
    }
    return { success: true };
  } catch (err: any) {
    return { error: err.message };
  }
}

export async function getCargosAction() {
  try {
    const { data: existingCargos, error } = await supabaseAdmin.from('cargos').select('*').order('created_at', { ascending: true });
    if (error) throw error;
    
    if (!existingCargos || existingCargos.length === 0) {
      const defaultCargos = [
        { descripcion: 'Presidente' },
        { descripcion: 'VicePresidente' },
        { descripcion: 'Secretario(a)' },
        { descripcion: 'Vocal' }
      ];
      const { data: newCargos, error: insertError } = await supabaseAdmin.from('cargos').insert(defaultCargos).select('*');
      if (insertError) throw insertError;
      return { data: newCargos };
    }
    
    return { data: existingCargos };
  } catch (err: any) {
    return { error: err.message };
  }
}

async function fetchAllEscolarRows<T = any>(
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
    if (applyFilter) query = applyFilter(query);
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

// 11. Archivar elección escolar: congela votos y candidatos en snapshot_historico,
// conserva votos para análisis demográfico, y limpia padrón de estudiantes y comité electoral escolar.
export async function archiveEscolarElectionAction(electionId: string) {
  try {
    await ensureSuperAdmin();
    if (!electionId) {
      return { error: "No se proporcionó el identificador de la elección escolar." };
    }

    // 1. Obtener listas y candidatos de la elección
    const { data: partiesData, error: partErr } = await supabaseAdmin
      .from("partidos")
      .select("id, nombre, logo_url, nivel, numero_lista, partido_candidatos(cargo_id, cargos(descripcion), estudiantes(id, dni, nombres, apellidos, grado, seccion, nivel))")
      .eq("eleccion_id", electionId)
      .order("numero_lista", { ascending: true });

    if (partErr) throw partErr;

    // 2. Obtener todos los votos emitidos (paginando sin límite de 1000)
    const votes = await fetchAllEscolarRows(
      "votos",
      "id, partido_id, grado_votante, seccion_votante, nivel_votante",
      q => q.eq("eleccion_id", electionId)
    );

    // 3. Obtener todos los estudiantes hábiles y miembros del comité escolar
    const allEstudiantes = await fetchAllEscolarRows(
      "estudiantes",
      "id, rol"
    );

    const eligibleOrComite = allEstudiantes.filter(
      (s: any) =>
        s.id !== "00000000-0000-0000-0000-000000000000" &&
        s.rol !== "superadmin" &&
        s.rol !== "administrador"
    );

    const totalEstudiantes = eligibleOrComite.length;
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
        totalEstudiantes,
        votosEmitidos: totalVotes,
        porcentajeParticipacion: totalEstudiantes > 0 ? (totalVotes / totalEstudiantes) * 100 : 0
      }
    };

    // 4. Guardar snapshot histórico y desactivar elección (manteniendo filas en `votos`)
    const { error: updErr } = await supabaseAdmin
      .from("elecciones")
      .update({
        esta_activa: false,
        snapshot_historico: snapshotPayload
      })
      .eq("id", electionId);

    if (updErr) throw updErr;

    // 5. Limpiar relaciones en partido_candidatos para los estudiantes a eliminar (ya congelados en snapshot_historico)
    const studentIdsToDelete = eligibleOrComite.map((s: any) => s.id).filter(Boolean);
    for (let i = 0; i < studentIdsToDelete.length; i += 200) {
      const chunk = studentIdsToDelete.slice(i, i + 200);
      await supabaseAdmin.from("partido_candidatos").delete().in("estudiante_id", chunk);
    }

    // 6. Vaciar padrón estudiantil y comité electoral escolar (preservando superadmin/administrador)
    for (let i = 0; i < studentIdsToDelete.length; i += 200) {
      const chunk = studentIdsToDelete.slice(i, i + 200);
      const { error: delEstErr } = await supabaseAdmin
        .from("estudiantes")
        .delete()
        .in("id", chunk);
      if (delEstErr) throw delEstErr;
    }

    // También limpiar cualquier cuenta de comité escolar en `administradores` si existiera
    await supabaseAdmin
      .from("administradores")
      .delete()
      .eq("rol", "comite");

    return {
      success: true,
      archivedParties: partiesWithStats.length,
      totalVotos: totalVotes,
      clearedStudents: studentIdsToDelete.length
    };
  } catch (err: any) {
    return { error: err.message || "Error al archivar la elección escolar." };
  }
}

// 12. Obtener resultados históricos escolares (con paginación y respaldo en snapshot_historico)
export async function getHistoricalEscolarResultsAction(eleccionId: string) {
  try {
    if (!eleccionId) return { error: "ID de elección no proporcionado." };

    const { data: elecData, error: elecErr } = await supabaseAdmin
      .from("elecciones")
      .select("id, titulo, fecha_votacion, creado_en, snapshot_historico")
      .eq("id", eleccionId)
      .single();

    if (elecErr) throw elecErr;

    const votes = await fetchAllEscolarRows(
      "votos",
      "id, partido_id, grado_votante, nivel_votante",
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
      snapshotTotalVotes = Number(rawSnap.totalVotes || 0);
    }

    const useLiveVotes = votes.length > 0 || snapshotTotalVotes === 0;
    const totalVotes = useLiveVotes ? votes.length : snapshotTotalVotes;
    const blankVotes = useLiveVotes
      ? votes.filter((v: any) => v.partido_id === null).length
      : snapshotBlankVotes;

    const results = partiesSnapshot.map((p: any) => {
      const pVotes = useLiveVotes
        ? votes.filter((v: any) => v.partido_id === p.id).length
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
        partido_candidatos: []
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
    return { error: err.message || "Error al obtener resultados históricos escolares." };
  }
}
