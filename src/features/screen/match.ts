// Finds what a person meant by what they called it. Speech brings small slips, other endings and words around the name.

interface Named { words: readonly (string | undefined)[] }

/** Words that say what kind of thing it is, or nothing at all. They only count when nothing else was said. */
const FILLER = new Set(("a an the my this that one from by about with of on in at to for email mail message event appointment meeting task tile tab page note chat project please " +
  "emails mails messages events appointments meetings ones only just button switch filter option menu field box " +
  "o os as um uma meu minha meus minhas este esta esse essa aquele aquela do da dos das de no na nos nas em com sobre para por mensagem evento compromisso reuniao tarefa bloco aba pagina nota conversa projeto favor " +
  "mensagens eventos compromissos so somente apenas botao opcao filtro campo " +
  "от на за с със в във до по моя моят моето моите този тази това тези имейл имейла писмо писмото съобщение съобщението събитие събитието среща срещата задача задачата плочка плочката раздел раздела бележка бележката чат чата проект проекта моля " +
  "имейли имейлите писма писмата съобщения съобщенията събития събитията само бутон бутона филтър филтъра поле полето " +
  "le la les l un une des du de d mon mes ce cet cette ces celui celle au aux dans sur avec pour par message courriel evenement rendez vous reunion tache tuile onglet discussion projet s il te plait seulement bouton filtre champ " +
  "der die das den dem des ein eine einen einem einer meine meinen meinem dieser diese dieses diesen von vom zu zum zur im am mit uber fur auf nachricht nachrichten termin termine besprechung aufgabe kachel seite notiz projekt bitte nur schalter feld " +
  "il lo gli i uno mio mia miei mie questo questa quel quello quella del della dello dei delle degli al alla allo con su per messaggio messaggi riunione appuntamento attivita riquadro scheda progetto favore solo pulsante filtro " +
  "el los las una unos unas mi mis esta ese esa aquel del con en mensaje mensajes correo correos cita reunion tarea mosaico pestana proyecto boton").split(" "));

export const plain = (text: string) => text.normalize("NFKD").replace(/\p{M}+/gu, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const FILLERS = new Set([...FILLER].map(plain));
const wordsIn = (text: string) => plain(text).split(" ").filter(Boolean);

/** Whether two words differ by one letter at most. */
function near(a: string, b: string): boolean {
  if (Math.min(a.length, b.length) < 4 || Math.abs(a.length - b.length) > 1) return false;
  let at = 0;
  while (at < a.length && a[at] === b[at]) at++;
  const long = a.length >= b.length ? a : b, short = long === a ? b : a;
  return long.slice(at + 1) === short.slice(long.length === short.length ? at + 1 : at);
}
const alike = (said: string, there: string) => said === there ? 1 : said.length > 2 && there.startsWith(said) || there.length > 3 && said.startsWith(there) ? 0.8 : near(said, there) ? 0.6 : 0;

/** From 0 to 1: how much of what was said is in these names. The first one counts a little more. */
function score(said: readonly string[], item: Named): number {
  const names = item.words.map(name => wordsIn(name ?? ""));
  const found = said.map(word => Math.max(0, ...names.flatMap((name, index) => name.map(there => alike(word, there) * (index ? 0.95 : 1)))));
  const all = found.reduce((sum, one) => sum + one, 0) / said.length;
  // Exactly its name beats a longer name that only holds the same words.
  return names.some(name => name.join(" ") === said.join(" ")) ? all + 1 : all;
}

/** Whether that is all of one of these names. The words around a name may differ, such as “the archive button”. */
export function isCalled(what: string, names: Named["words"]): boolean {
  const own = (text: string) => { const all = wordsIn(text), named = all.filter(word => !FILLERS.has(word)); return named.length ? named : all; };
  const whole = plain(what), said = own(what).join(" ");
  return !!whole && names.some(name => !!name && (plain(name) === whole || own(name).join(" ") === said));
}

/** The best matches, all equally good, in the order they are shown. More than half of what was said has to be there, or with `sure` nearly all of it. */
export function matching<Item extends Named>(what: string, items: readonly Item[], sure = false): Item[] {
  const all = wordsIn(what), named = all.filter(word => !FILLERS.has(word)), said = named.length ? named : all;
  if (!said.length) return [];
  const scored = items.map(item => ({ item, at: Math.max(score(said, item), named.length === all.length ? 0 : score(all, item)) }));
  const best = Math.max(0, ...scored.map(({ at }) => at));
  return best > (sure ? 0.75 : 0.5) ? scored.filter(({ at }) => at > best - 0.001).map(({ item }) => item) : [];
}
