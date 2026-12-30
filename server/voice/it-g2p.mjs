// Italian letters to sounds for Kokoro-82M: rules, plus lists for what the spelling leaves open, which is mostly the stress.
// Written for Unswitch. No eSpeak or other GPL parts.

const list = words => new Set(words.trim().split(/\s+/));

const WEAK = list("il lo la i gli le un uno una di a da in con su per tra fra e ed o od che del dello della dei degli delle al allo alla ai agli alle dal dallo dalla dai dagli dalle nel nello nella nei negli nelle sul sullo sulla sui sugli sulle mi ti si ci vi ne se ma l d c un dell all dall nell sull quest quell col");
const WORDS = {
  email: "imˈɛil", mail: "mˈɛil", software: "sˈɔftwer", web: "wˈɛb", google: "ɡˈuɡol", gmail: "dʒimˈɛil", online: "onlˈain", whatsapp: "wˈatsap", wifi: "waifˈai", outlook: "ˈautluk", computer: "kompjˈuter",
  file: "fˈail", unswitch: "answˈitʃ", chat: "tʃˈat", gigabait: "dʒiɡabˈait", megabait: "meɡabˈait", desktop: "dˈɛsktop", server: "sˈɛrver", browser: "brˈauzer", ok: "okˈɛi", password: "pˈasword", account: "akˈaunt", podcast: "pˈɔdkast", gli: "ʎi",
  zero: "dzˈɛro", invio: "invˈio", avvio: "avːˈio", rinvio: "rinvˈio", live: "lˈaiv", privacy: "prˈaivasi", menu: "menˈu", menù: "menˈu", video: "vˈideo", area: "ˈarea", aree: "ˈaree", routine: "rutˈin", database: "databˈeis", driver: "drˈaiver", hardware: "ˈardwer", mouse: "mˈaus", zoom: "dzˈum", new: "njˈu", login: "loɡˈin", chattare: "tʃatːˈare", qualsiasi: "kwalsˈiasi", compaiono: "kompˈajono", appaiono: "apːˈajono",
  cui: "kˈui", buio: "bˈuio", james: "dʒˈeims", george: "dʒˈɔrdʒ", leader: "lˈider", hall: "ˈɔl", aereo: "aˈɛreo", periodo: "perˈiodo",
  ho: "ˈɔ", hai: "ˈai", ha: "ˈa", hanno: "ˈanːo", è: "ˈɛ",
};

/** Stress on the third syllable from the end. The suffixes below cover the regular ones. */
const EARLY = list(`
  albero angelo anima animo ancora_ aprile_ arabo articolo asino atomo attimo autobus azienda_ balsamo bambola calcolo camera camere cattedra cellula cenere chiacchiera chilometro chilometri
  chirurgo_ cinema_ circolo classico codice codici collera comodo compito compiti complice computo credito crimine culmine debito debole deposito dialogo diavolo difficile dodici domenica dominio_ edera
  edile_ epoca esercito esito facile femmina fertile fisico folgore fragile fulmine genere generi genero giovane giovani giudice grandine indice indici indirizzo_ infimo inutile isola isole lacrima
  lampada lampade lettera lettere limite limiti linea_ liquido logico macchina macchine maschera massimo massima medico meglio_ mercoledì_ metodo metodi minimo minima missile mobile mobili monaco
  musica nobile nocciolo nuvola numero numeri nuvole ordine ordini origine orologio_ ospite ospiti pagina pagine paragrafo parola_ pecora perdere perdite perdita pericolo pericoli piccolo piccola piccoli piccole
  plastica polvere popolo portico possibile povero prestito pratica preside prendere principe problema_ prossimo prossima prossimi prossime pubblico quattordici quindici radice_ rapido redine regola regole
  ridicolo rischio_ romanzo_ sabato sandalo scandalo scatola sedici secolo secoli semplice semplici sentire_ seguito simile simili sindaco singolo singola singoli singole solido spirito stimolo stomaco strepito
  subito suocera tavola tavolo tavoli tavole tecnica telefono telefoni tempora tenero termine termini timido titolo titoli traffico tredici tribunale_ ultimo ultima ultimi ultime umido undici unico utile utili
  valido valida validi valide vedere_ vendere vergine vescovo vincolo vincere vipera vittima vivere scrivere leggere mettere chiedere chiudere decidere rispondere spendere scegliere_ correre credere crescere
  essere nascere rompere rendere risolvere ricevere_ permettere promettere trasmettere aggiungere raggiungere giungere piangere stringere spingere vincere togliere cogliere sciogliere scendere accendere
  difendere offendere attendere intendere estendere dipendere sospendere prendere comprendere riprendere apprendere sorprendere dividere uccidere ridere sorridere perdere discutere distruggere proteggere
  correggere eleggere friggere dirigere esigere redigere volgere rivolgere svolgere coinvolgere sconvolgere muovere rimuovere promuovere piovere includere escludere concludere iscrivere descrivere trascrivere
  sottoscrivere confondere nascondere corrispondere fondere diffondere conoscere riconoscere concedere succedere procedere precedere accedere eccedere richiedere assistere insistere esistere resistere consistere
  vendere battere combattere riflettere ammettere commettere smettere scommettere connettere cedere cuocere_ nuocere_ esprimere imprimere comprimere sopprimere assumere riassumere consumere presumere
  dicono fanno_ vengono possono vogliono devono debbono tengono salgono escono leggono scrivono mettono chiedono vedono credono sentono aprono partono finiscono capiscono preferiscono
  parlano arrivano mandano trovano mostrano usano aspettano lavorano restano passano portano guardano cercano pensano provano iniziano_ servono contano cambiano_ mancano diventano sembrano entrano tornano
  pagano toccano lasciano_ prenotano confermano aggiornano controllano funzionano abitano creano_ ricordano contengono rimangono siano_ stiano_ vadano possano vogliano_ debbano vengano facciano_ dicano scrivano
  parlami mandami dimmi_ mostrami scrivimi leggimi trovami inviami ricordami aggiungi_ cercami mandalo inviala invialo aprilo chiudilo salvalo annullalo eliminalo fallo_ prenotalo
  modifica modifichi modificano applica applicano indica indicano verifica verificano significa pubblica pubblicano comunica comunicano carica scarica caricano scaricano duplica
  organizza_ sincronizza_ autorizza_ visita abita evita_ elimina eliminano termina terminano determina ordina ordinano nomina domina illumina esamina immagina immagine immagini margine margini
  libero libera liberi libere numera considera desidera desiderano tempera opera opere supera recupera genera generano cinque_ camicia_ celebre lepre_ funebre
  semaforo parametro parametri perimetro termometro centimetro centimetri millimetro millimetri metodo periodo episodio_ sinonimo anonimo autonomo economo astronomo fotografo geografo biografo
  psicologo biologo catalogo prologo epilogo monologo analogo omologo sviluppano carattere caratteri camerieri_ passeri zucchero gambero numerico ricovero papavero
  automobile automobili immobile immobili portatile versatile mensile_ stabile disponibile gondola pillola briciola formula formule capitolo capitoli spettacolo miracolo ostacolo veicolo veicoli muscolo
  oracolo cumulo accumulo modulo moduli angolo angoli triangolo rettangolo calcola_ nebbia_ protocollo_ simbolo simboli discepolo monopolio_ scrupolo nottambulo preambolo
  attivita_ qualita_ interprete semestre_ algebra tenebre palpebra cattedra
  satellite satelliti solito solita solite soliti insolito seguito zingaro unanime ipotesi mammifero mammiferi pascolo settimo settima ottimo ottima ottimi analisi arcipelago indagine indagini penisola mediterraneo
  antartide dibattito metafora argine nascita castano_ spegnere ebola festival internet estero esteri dettaglio_ enfasi sintesi crisi_ tesi_ genesi parentesi diocesi ultimamente_ opinione_ transito merito meriti
  credito crediti ambito ambiti ovvio_ intimo intima mitico catodo elettrico energico ospedale_ cronaca monaca tattica sterile docile gracile agile vigile fossile tessile rettile codici vertice vertici apice apici
  tramite tramiti semantico semantica semantici semantiche revoca revocano anticipo anticipi rapido rapida rapidi rapide inizi_ buonasera_ monouso_ decidono distinguono pensile
  artefice pontefice semplicita_ forbici mandorla fiaccola tegola favola favole virgola virgole bussola tombola gondole spigolo cumuli regolo popoli scapolo pascoli cavolo cavoli nuovamente_ polizza polizze camice
  opuscolo articoli calcoli circolo circoli residuo_ interno_ passero lettere ingrediente_ dattero numerose_ kilometro kilometri fosforo atmosfera_ cratere sfere_ zingari pettine cardine cardini
  ordinami segnala_ prenota_ ricorda_ archivia_ specifica specifici evitano_ spiegano_ occupano spostano guidano salvano leggile leggili mandale mandali aprila chiudila mostramelo mandamelo
  stavolta_ nessuno_ mescola_ rotola coccola zolfo_ gratis_ lapis euro_ pubbliche tecniche pratiche diamine cavia_ alito fegato rogito tacito implicito esplicito illecito lecito gomito vomito debiti inedito
  assistono esistono incontrano somigliano_ richiedono risultano presentano riguardano rappresentano utilizzano consentono offrono coprono corrono muoiono_ crollano sperano firmano ascoltano guidano
`.replace(/\S+_/g, ""));
/** Where an i before a final vowel carries the stress. */
const LONG_I = /(?:log|graf|nom|crat?z?|fon|sof|metr|atr|arch|pat|gam|erb|geograf|ener?g|alle?rg|strateg|bug|^v|farmac|compagn|simpat|antipat|foll|mal[ai]tt|econom|autonom|fantas|poes|tecnolog|iron|armon|sinfon|batter|galler|librer|segreter|pizzer|trattor|lotter|periferi?|categor|teor|garanz|anarch|acropol|democraz|burocraz|pol[ii]z|abbaz|^z|^m|mag|reg|scrivan|eres|ipocris)i[ae]$/;
const NOT_LONG_I = /(?:mater|miser|fer|ser|arter|artiglier)i[ae]$/;
/** Words in -ano whose stress is on the a. After any other stem, -ano is what "they" do. */
const LONG_ANO = /(?:i|^m|^s|^v|^str|^inv|^r|^urb|^um|rom|lont|americ|afric|messic|mil|tosc|div|vill|sovr|capit|aeropl|vatic|mond|pugli|nostr|cub|merid|lonti|catal|ott|sult|cort|par|bris|inum|urb|gabbi|pant|ulu|alti|gu)ano$/;
const DZ_START = /^(?:zero|zona|zone|zaino|zaini|zebra|zanzar|zelo|zenzero|zinco|zodiac|zoo)/;
const DZ_INSIDE = /(?:azien|roman|pran|bron|garz|orizz|azzurr|mezz|dozz|bizz|gazz|ozon|donz|razz[oi]$|ozzi)|^(?!pizz|vizi|stizz).*izz/;

const ACCENT = { à: "a", è: "ɛ", é: "e", ì: "i", í: "i", ò: "ɔ", ó: "o", ù: "u", ú: "u", î: "i" };
const VOWEL = /[aeiouàèéìíòóùúî]/;
const FRONT = /[eièéìí]/;

function sounds(word) {
  const out = [], add = (sound, more) => out.push({ sound, ...more });
  const vowel = c => add(ACCENT[c] ?? c, { vowel: true, accent: c in ACCENT });
  for (let i = 0; i < word.length; i++) {
    const c = word[i];
    if (VOWEL.test(c)) { vowel(c); continue; }
    const twice = word[i + 1] === c;
    if (twice) i++;
    const next = word[i + 1] ?? "", after = word[i + 2] ?? "", long = twice ? "ː" : "";
    // The i of "ciao" only softens the c. In "farmacia" it is a vowel of its own.
    const silentI = () => { if (/[iì]/.test(next) && VOWEL.test(after) && !(i + 3 === word.length && LONG_I.test(word))) i++; };
    if (c === "c" && next === "h") { add(`k${long}`); i++; }
    else if (c === "g" && next === "h") { add(`ɡ${long}`); i++; }
    else if (c === "c" && FRONT.test(next)) { add(`tʃ${long}`); silentI(); }
    else if (c === "c") add(`k${long}`);
    else if (c === "q") add("k");
    else if (c === "g" && next === "l" && /[iì]/.test(after) && !/^(?:gli[ct]|negligen|angli|glicin)/.test(word.slice(Math.max(0, i - 2)))) {
      add("ʎː");
      i++;
      if (VOWEL.test(word[i + 2] ?? "")) i++;
    }
    else if (c === "g" && next === "n") { add("ɲː"); i++; if (word[i + 1] === "i" && VOWEL.test(word[i + 2] ?? "") && !LONG_I.test(word)) i++; }
    else if (c === "g" && FRONT.test(next)) { add(`dʒ${long}`); silentI(); }
    else if (c === "g") add(`ɡ${long}`);
    else if (c === "s" && next === "c" && FRONT.test(after)) { add(i ? "ʃː" : "ʃ"); i++; if (word[i + 1] === "i" && VOWEL.test(word[i + 2] ?? "") && !(i + 3 === word.length && LONG_I.test(word))) i++; }
    else if (c === "s" && next === "h") { add("ʃ"); i++; }
    else if (c === "s") add(!twice && ((VOWEL.test(word[i - 1] ?? "") && VOWEL.test(next)) || /[bdglmnrv]/.test(next)) ? "z" : `s${long}`);
    else if (c === "z") add((DZ_START.test(word) && i === 0) || (twice && DZ_INSIDE.test(word)) || /(?:roman|pran|bron|gar|don|^bi)z$/.test(word.slice(0, i + 1)) || /^(?:azien|zuccher|zingar)/.test(word) && i < 2 ? `dz${long}` : `ts${long}`);
    else if (c === "n") add(/[cgq]/.test(next) && !FRONT.test(after) ? "ŋ" : `n${long}`);
    else if (c === "p" && next === "h") { add("f"); i++; }
    else if (c === "j" || c === "y") add(VOWEL.test(next) ? "j" : "i", VOWEL.test(next) ? undefined : { vowel: true });
    else if (c === "x") { add("k"); add("s"); }
    else if (c === "w") add("w");
    else if (/[bdfklmprtv]/.test(c)) add(`${c}${long}`);
  }
  return out;
}

function stressed(word, list) {
  const nuclei = list.flatMap((item, i) => item.vowel ? [i] : []);
  // "scriverti" is stressed like "scrivere".
  const [, base] = word.match(/^(.{2,}[aei]r)(?:mi|ti|si|ci|vi|lo|la|li|le|ne|gli|melo|telo|celo|selo|mene|tene)$/) ?? [];
  if (base) {
    const full = glide(`${base}e`, sounds(`${base}e`)), at = stressed(`${base}e`, full);
    if (list[at]?.vowel) return at;
  }
  const accent = nuclei.find(i => list[i].accent);
  if (accent !== undefined || nuclei.length < 2) return accent ?? nuclei[0];
  if (list.at(-1).tail) return nuclei.at(-1);
  const early = EARLY.has(word)
    || /(?:[aeiou][bt]?[ai]bil[ei]|[ai]bil[ei]|evol[ei]|issim[oaie]|esim[oaie]|[^c]ic(?:o|a|i|he)|ic(?:ano|ono)|olog[oaih]e?|ograf[oaih]e?|omen[oi]|(?:av|ev|iv)ano|(?:ar|er|ir)ono|(?:ebb|ess|ass|iss|as|is|us|ec|enn|ept)ero|[aeiou]?tor[ie]o|iscono|[^aeiou]ono|(?:in|ud|it|om|ig)in[ei]|[ai]tud[ei]n[ei]|cid[ei]|(?:ar|er|ir)(?:mel|cel|vel|tel|sel)[oaie]|and[oa](?:lo|la|li|le)|endo(?:lo|la|li|le))$/.test(word) && !/(?:amic|nemic|antic|fatic|radic|pudic|mendic|rubric|lombric|vesic|formic|ortic|bu|per?d|d|tu|s|ner)(?:o|a|i|he)$|^(?:buono|suono|sono|tuono|dono|trono|perdono|abbandono|frodono|dico|dica|fico|amici|felici|cornic[ei]|vernic[ei])$/.test(word)
    || (word.endsWith("ere") && !/(?:^av|^ri?av|(?:^|ri|pre|prov|stra)ved|(?:^|os)sed|pot|dov|sap|vol|ten|man|god|cad|acc?ad|giac|piac|tac|val|par|tem|iss|i|^b)ere$/.test(word))
    || (word.endsWith("ano") && !LONG_ANO.test(word) && nuclei.length > 2);
  return nuclei.at(early && nuclei.length > 2 ? -3 : -2);
}

/** An unstressed i or u before a vowel glides. */
function glide(word, list) {
  const lastTwo = list.length > 1 && list.at(-1).vowel && list.at(-2).vowel;
  const longI = lastTwo && list.at(-2).sound === "i" && LONG_I.test(word) && !NOT_LONG_I.test(word);
  return list.map((item, i) => {
    if (!item.vowel || item.accent || !/^[iu]$/.test(item.sound)) return item;
    const next = list[i + 1];
    if (next?.vowel && !(longI && i === list.length - 2) && !(list.length <= 3 && i === list.length - 2 && item.sound === "i") && !/^(?:tu|su|du)[aeoi]i?$/.test(word)) return { sound: item.sound === "i" ? "j" : "w" };
    if (list[i - 1]?.vowel && !(next?.vowel) && !/^(?:[iu])$/.test(list[i - 1].sound)) return { sound: item.sound, tail: true };
    return item;
  });
}

/** Stressed e and o are open or closed. The ending decides for most words. */
function open(word, list, stress) {
  const item = list[stress];
  if (!item || item.accent || !/^[eo]$/.test(item.sound)) return list;
  const before = list[stress - 1]?.sound, tail = list.slice(stress).map(x => x.sound).join("");
  const syllables = list.slice(stress).filter(x => x.vowel).length;
  let wide = syllables > 2;
  if (item.sound === "e") {
    if (/^e(?:ntɛ?|nt[ei]|nts[aeo]|lː[oaie]|rs[oaie]|r[bdklmnptv][oaie]|st[oaie]|kː?[oi]|nd[oaie]|ts(?:ː?)[oi]|ttr|kn)/.test(tail) || before === "j") wide = true;
    if (/^e(?:tː[oaie]|tsː[aeo]|z[ei]|sk[oaie]|ɲː|ʎː|r[ae]$|v[oaie]|nː|sː[oaie]|t[oaie])/.test(tail) && before !== "j") wide = false;
    if (/ment[eio]$/.test(word)) wide = false;
  } else {
    if (/^o(?:l[oaie]|r[jtpdk]|sː?t|lt|kː?|tː?[oaie]|f|p|dʒ|lː|b|rɲ|ʎː)/.test(tail) || before === "w") wide = true;
    if (/^o(?:n|r[eiao]|z[oaie]|ŋ|m|rn|ndo|sː|lt|v)/.test(tail) && before !== "w") wide = false;
  }
  return list.with(stress, { ...item, sound: wide ? (item.sound === "e" ? "ɛ" : "ɔ") : item.sound });
}

export function italianWord(word) {
  if (Object.hasOwn(WORDS, word)) return WORDS[word];
  const glided = glide(word, sounds(word));
  const stress = WEAK.has(word) ? -1 : stressed(word, glided);
  return open(word, glided, stress).map((item, i) => (i === stress ? "ˈ" : "") + item.sound).join("");
}

/** A stretch of written-out text without punctuation. An elided word runs into the next: "l’email". */
export const italianToIpa = text => (text.toLowerCase().match(/[\p{L}\p{M}]+’?/gu) ?? [])
  .map(word => word.endsWith("’") ? italianWord(word.slice(0, -1)).replace("ˈ", "") : `${italianWord(word)} `).join("").trim();
