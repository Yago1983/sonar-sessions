// Journal technique. Règle : jamais d'e-mail ni de nom dans le journal.
// Le "detail" ne doit contenir que des codes, des identifiants de commande ou des nombres.

export async function noter(env, maintenant, niveau, evenement, commandeId = null, detail = null) {
  try {
    await env.DB.prepare(
      'INSERT INTO journal (quand, niveau, evenement, commande_id, detail) VALUES (?,?,?,?,?)',
    ).bind(maintenant.toISOString(), niveau, evenement, commandeId, detail ? String(detail).slice(0, 300) : null).run();
  } catch {
    // Le journal ne doit jamais faire échouer une opération.
  }
}
