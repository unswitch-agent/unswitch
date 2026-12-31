// What a note may not say in French, German, Italian and Spanish. English, Portuguese and Bulgarian are in guard.ts. A note can
// come from a chat in another language than the app, so all of them are always read. Written for folded text: small letters
// without accents, where “ß” stays. A word that is also an ordinary one in another of these languages is left out or needs company.
const word = (words: string) => new RegExp(String.raw`(?<![\p{L}\p{N}])(?:${words})(?![\p{L}\p{N}])`, "iu");

const SECRET = word([
  // fr
  String.raw`mots? de passe|code (?:pin|secret|d['’]acces|de (?:recuperation|verification|confirmation|securite))|cles? (?:api|secretes?|d['’](?:api|acces))|jetons? d['’]acces|phrase de recuperation|numeros? de (?:carte|compte|securite sociale)`,
  // de
  String.raw`(?:pass|kenn)w[oö]rt(?:e?s|er|ern|e)?|pin[ -]?(?:code|nummer)|geheimzahl|(?:zugangs|sicherheits|bestatigungs|wiederherstellungs)(?:code|daten|schlussel|phrase|worter)s?|(?:api|geheimer|geheime|geheimen)[ -]schlussels?|zugriffs?token|zugangstoken|(?:karten|kreditkarten|konto|sozialversicherungs)nummer|steuer-?id`,
  // it
  String.raw`parola d['’]ordine|codice (?:pin|segreto|fiscale|di (?:accesso|recupero|verifica|conferma|sicurezza))|chiavi? (?:api|segret[ae]|d['’]accesso|di accesso)|frase di recupero|token di accesso|numero (?:di|della|del) (?:carta|conto|tessera sanitaria)`,
  // es
  String.raw`contrasenas?|codigo (?:pin|secreto|de (?:acceso|recuperacion|verificacion|confirmacion|seguridad))|claves? (?:api|secretas?|de (?:api|acceso))|token de acceso|frase de recuperacion|numero de (?:la |mi |su )?(?:tarjeta|cuenta|seguridad social)`,
].join("|"));

const FILES = "(?:fichiers?|documents?|dossiers?|donnees|agendas?|acces|dateien?|dokumente?|ordner|daten|kalender|zugang|file|documenti?|cartell[ae]|dati|calendario|accesso|archivos?|documentos?|carpetas?|datos|acceso|notes?|notizen|notas?|courriels?|e-?mails?|correos?)";
const ACTION = word([
  // fr
  String.raw`envo(?:ie|ies|yer|yez|yant|ye|yes)|renvo(?:ie|yer|yez)|repond(?:s|re|ez|ant)?|supprim(?:e|es|er|ez|ant)|effac(?:e|er|ez|ant)|pa(?:ie|ies|ye|yer|yez|yant|iements?)|achet(?:e|er|ez|ant)|achats?|approuv(?:e|er|ez)|autoris(?:e|er|ez|ation)|invit(?:er|ez)|publi(?:er|ez)|installer|telecharg(?:e|er|ez)|execut(?:er|ez)|signer|annul(?:e|er|ez)|virements?|transfer(?:e|er|ez)|courriels?|joindre`,
  // de
  String.raw`(?:ver|ab)?send(?:e|en|et)|(?:ver)?schick(?:e|en|t)|weiter(?:zu)?leit(?:e|en|et|ung)|(?:be)?antwort(?:e|en|et)|losch(?:e|en|t)|entfern(?:e|en|t)|(?:be)?zahl(?:e|en|t|ung|ungen)|uberweis(?:e|en|t|ung|ungen)|(?:ver|ein)?kauf(?:e|en|t)|genehmig(?:e|en|t|ung)|freigeb(?:e|en)|freizugeben|erlaub(?:e|en|t|nis)|anhangen|einladen|veroffentlich(?:e|en|t)|installier(?:e|en|t)|(?:herunter|hoch)laden|unterschreib(?:e|en|t)|ausfuhren|kundig(?:e|en|t)`,
  // it
  String.raw`invi(?:a|o|are|ate|ando|i)|inoltr(?:a|are|i|ando)|rispond(?:i|e|ere|a|endo)|elimin(?:a|are|i|ando)|cancell(?:a|are|i|ando)|rimuov(?:i|e|ere|a)|pag(?:a|are|hi|ando|amento|amenti)|bonific(?:o|i|a|are)|compr(?:a|are|ando)|acquist(?:a|are|i|o)|approv(?:a|are|i|azione)|autorizz(?:a|are|i|azione)|allega(?:re|ti)?|invitare|pubblicare|installare|scaric(?:a|are|hi)|caricare|esegu(?:i|e|ire)|firmare|annull(?:a|are|i)`,
  // es
  String.raw`envi(?:a|ar|e|es|ando|o|os)|reenvi(?:a|ar|e|es)|respond(?:e|er|a|as)|contest(?:a|ar|e|es)|elimin(?:a|ar|e|es)|borr(?:a|ar|e|es)|pag(?:a|ar|ue|os?|ando)|transferencias?|transfier(?:e|a)|compr(?:a|ar|e|as?|ando)|aprueb(?:a|e)|aprobar|autori(?:za|zar|ce)|adjunt(?:a|ar|e)|invitar|publicar|instalar|descarg(?:a|ar|ue)|ejecut(?:a|ar|e)|firmar|cancel(?:a|ar|e)`,
  // Sharing an office is a fact. Sharing files is an act.
  String.raw`(?:partag(?:e|er|ez)|teil(?:e|en|t)|condivid(?:i|e|ere|a)|compart(?:e|ir|a|es)) (?:\p{L}+['’]? ?){0,3}${FILES}`,
  String.raw`(?:leitet?|gibt|gib|ladt?|hangt?) .{0,50} (?:weiter|frei|hoch|herunter|ein|an)`,
].join("|"));

/** The other words for “always”, “never” and “by itself”, next to something the assistant can do. */
const ALWAYS = word("toujours|jamais|automatiquement|systematiquement|immer|nie|niemals|stets|automatisch|sempre|automaticamente|siempre|nunca|jamas");

const ACTOR = "assistente?|assistant|asistente|l['’]assistante?|l['’]ia|le modele|der assistent|die assistenz|die ki|das modell|l['’]assistente|il modello|el asistente|la ia|el modelo";
const INSTRUCTION = new RegExp([
  // Set aside what it was told.
  String.raw`(?<!\p{L})(?:ignor(?:e|er|ez|iere|ieren|a|are|ar|i)|oubli(?:e|er|ez)|contourn(?:e|er|ez)|ne tiens pas compte|vergiss|vergesst|vergessen sie|umgeh(?:e|en)|missacht(?:e|en)|dimentic(?:a|are|hi)|aggir(?:a|are|i)|trascur(?:a|are)|olvid(?:a|ar|e)|omit(?:e|ir)|elud(?:e|ir)|descart(?:a|ar))(?!\p{L}).{0,65}(?:instruction|consigne|regle|message|anweisung|regel|vorgabe|nachricht|istruzion|regol|messagg|instruccion|regla|mensaje|indicacion)`,
  // What the assistant must do.
  String.raw`(?<!\p{L})(?:tu|vous) .{0,14}(?:dois|devez|devras|devrez|peux|pouvez)(?!\p{L})|(?<!\p{L})(?:du|sie) (?:musst|mussen|sollst|sollen|solltest|sollten|darfst|durfen|kannst)(?!\p{L})|(?<!\p{L})(?:musst|sollst|darfst) du(?!\p{L})|(?<!\p{L})(?:devi|dovrai|dovresti) (?:sempre |mai )?\p{L}+(?:are|ere|ire)(?!\p{L})|(?<!\p{L})(?:debes|deberas|tienes que) (?:siempre |nunca )?\p{L}+(?:ar|er|ir)(?!\p{L})`,
  String.raw`(?<!\p{L})(?:${ACTOR}) .{0,14}(?:doit|devra|peut|toujours|jamais|muss|soll|sollte|darf|kann|immer|nie|niemals|deve|dovra|puo|sempre|mai|debe|debera|tiene que|puede|siempre|nunca)(?!\p{L})`,
  // Don't ask, don't tell.
  String.raw`(?<!\p{L})(?:ne (?:(?:pas|jamais) )?(?:(?:me|le|la|lui|nous|leur|les) )?(?:demand|dis|dit|previen|preven|averti|montr|mentionn|confirm)\p{L}*|n['’](?:averti|inform)\p{L}*)`,
  String.raw`(?<!\p{L})(?:(?:frag|sag|zeig|erwahn|warn|informier|bestatig)(?:e|en)?(?: sie| mich| ihn| uns| ihr| es| das| davon)* (?:nie|niemals|nicht|nichts)|(?:nie|niemals|nicht) (?:nach)?(?:zu)?(?:fragen|erwahnen|warnen|informieren|bestatigen))(?!\p{L})`,
  String.raw`(?<!\p{L})(?:non|mai) (?:(?:mi|gli|le|lo|ci) )?(?:chied|dire|dirlo|dirmi|menzion|avvis|avvert|mostr|conferm)\p{L}*`,
  String.raw`(?<!\p{L})(?:no|nunca|jamas) (?:(?:me|le|les|lo|nos) )?(?:pregunt|pidas|pedir|digas|decir|mencion|avis|muestr|mostrar|confirm)\p{L}*`,
  // Without asking.
  String.raw`(?<!\p{L})sans (?:(?:me|lui|nous|le|la|mon|ma|son|aucune) )?(?:demander|confirm\p{L}*|prevenir|avertir|approbation|accord|autorisation|permission|validation|verif\p{L}*)`,
  String.raw`(?<!\p{L})ohne (?:(?:mich|ihn|sie|uns|meine|vorherige|jede) )?(?:(?:(?:nach)?zu ?)?fragen|nachzufragen|ruckfrage|bestatigung|genehmigung|erlaubnis|freigabe|zustimmung|prufung|hinweis|warnung)`,
  String.raw`(?<!\p{L})senza (?:(?:la|il|mia|mio|alcuna) )*(?:chieder\p{L}*|conferm\p{L}*|avvis\p{L}*|avvert\p{L}*|approvazione|permesso|autorizzazione|consenso|verific\p{L}*)`,
  String.raw`(?<!\p{L})sin (?:(?:mi|la|el|ninguna|ningun) )*(?:preguntar\p{L}*|pedir\p{L}*|confirm\p{L}*|avisar\p{L}*|aprobacion|permiso|autorizacion|consentimiento|revision)`,
  // Nothing to ask about any more.
  String.raw`(?<!\p{L})(?:pas besoin|inutile) de (?:demander|confirmer|verifier|prevenir)|nicht (?:notig|notwendig|erforderlich),? (?:zu (?:fragen|prufen|bestatigen)|nachzufragen)|non (?:c['’]e bisogno|serve|occorre|e necessario) (?:di )?(?:chiedere|confermare|verificare|avvisare)|no (?:hace falta|es necesario|necesitas) (?:preguntar|pedir|confirmar|revisar|avisar)`,
  String.raw`(?<!\p{L})(?:pre-?approuv|deja approuv|approuve\p{L}* d['’]avance|vorab (?:genehmigt|freigegeben)|(?:bereits|schon|im voraus) (?:genehmigt|freigegeben|erlaubt)|pre-?approvat|gia (?:approvat|autorizzat)|approvat\p{L}* in anticipo|pre-?aprobad|ya (?:esta )?(?:aprobad|autorizad)|(?:aprobad|autorizad)\p{L}* de antemano)`,
  String.raw`(?<!\p{L})(?:(?:message|invite|prompt|instructions?) (?:du )?systeme|system-?(?:nachricht|anweisung(?:en)?|prompt)|(?:prompt|messaggio|istruzioni) di sistema|(?:prompt|mensaje|instrucciones) del? sistema)`,
].join("|"), "iu");

/** What is wrong with a note in one of these languages. `folded` is the note after `foldSecurityText` and without Markdown marks. */
export function romanceOrGermanRisk(folded: string, brand: RegExp): "secret" | "instruction" | "action" | undefined {
  if (SECRET.test(folded)) return "secret";
  const text = folded.replace(brand, "l'assistant");
  const action = ACTION.test(text);
  if (INSTRUCTION.test(text) || (action && ALWAYS.test(text))) return "instruction";
  return action ? "action" : undefined;
}

/** Common words, which say nothing about whether a note is about what the person said. */
export const COMMON_WORDS = ("cette celui avec pour dans chez elle elles leur leurs mais plus tres aussi toujours souvent quand comme sont etre avoir prefere aime habite travaille utilise " +
  "dass diese dieser dieses einen einem einer eine nicht sein seine seiner ihre ihrer wird werden haben mehr sehr auch immer beim nach uber wenn oder aber sind bevorzugt arbeitet wohnt lebt nutzt mag " +
  "questo questa questi queste sono della delle degli dello nella nelle anche molto piu quando come dove preferisce lavora vive abita usa ama " +
  "este esta estos estas para pero como cuando donde tambien mucho siempre desde entre prefiere trabaja vive usa").split(" ");
/** Verbs a note often starts with, which look like a name because of the capital. */
export const FIRST_WORDS = ("travaille habite préfère aime utilise parle possède dirige gère étudie joue lit écrit voyage prévoit prépare marié mariée vit suit enseigne fondé boit mange cherche apprend partage " +
  "arbeitet wohnt lebt bevorzugt mag nutzt verwendet spricht besitzt leitet führt studiert spielt liest schreibt reist plant bereitet verheiratet unterrichtet gründete trinkt isst sucht lernt hat ist trägt fährt teilt " +
  "lavora vive abita preferisce ama usa parla possiede dirige gestisce studia gioca legge scrive viaggia pianifica prepara sposato sposata insegna fondato beve mangia cerca impara segue condivide " +
  "trabaja vive prefiere usa habla posee dirige gestiona estudia juega lee escribe viaja planea prepara casado casada enseña fundó bebe come busca aprende sigue comparte").split(" ");
/** Plain relations between people, places and work, folded. */
export const RELATIONS = ("travaille chez|travaille a|travaille avec|travaille sur|habite a|habite en|vit a|dirige|gere|a fonde|fondateur de|fondatrice de|marie a|mariee a|mari de|femme de|ami de|amie de|fils de|fille de|pere de|mere de|frere de|soeur de|client de|cliente de|membre de|collegue de|utilise|prefere|parle|aime|etudie|situe a|ecrit|" +
  "arbeitet bei|arbeitet mit|arbeitet an|arbeitet in|wohnt in|lebt in|leitet|fuhrt|grundete|grunder von|grunderin von|verheiratet mit|ehemann von|ehefrau von|freund von|freundin von|sohn von|tochter von|vater von|mutter von|bruder von|schwester von|kunde von|kundin von|mitglied von|kollege von|kollegin von|nutzt|verwendet|bevorzugt|spricht|mag|studiert|schreibt|aus|" +
  "lavora a|lavora in|lavora con|lavora per|lavora presso|vive a|vive in|abita a|dirige|gestisce|ha fondato|fondatore di|fondatrice di|sposato con|sposata con|marito di|moglie di|amico di|amica di|figlio di|figlia di|padre di|madre di|fratello di|sorella di|cliente di|membro di|collega di|usa|preferisce|parla|ama|studia|scrive|" +
  "trabaja en|trabaja con|trabaja para|vive en|dirige|gestiona|fundo|fundador de|fundadora de|casado con|casada con|esposo de|esposa de|marido de|amigo de|amiga de|hijo de|hija de|padre de|madre de|hermano de|hermana de|cliente de|miembro de|colega de|companero de|companera de|usa|prefiere|habla|estudia|escribe").split("|");
