// Apps and websites can use a different language from the interface. Match all languages together.
// Keep the order of existing groups stable because the first matching phrase determines the review.
type ActionGroup = readonly [kind: "delete" | "send", phrases: readonly string[]];

const english: readonly ActionGroup[] = [
  ["delete", ["delete", "remove", "erase"]],
  ["send", ["send", "pay", "purchase", "buy"]],
  ["delete", ["empty trash", "don't save", "dont save", "discard", "uninstall"]],
  ["send", ["log out", "sign out", "shut down", "restart", "transfer", "place order"]],
  ["delete", ["move to trash", "overwrite", "reset", "revoke"]],
  ["send", ["unsubscribe"]],
  ["delete", ["wipe", "force quit"]],
  ["send", ["submit", "publish", "deploy", "merge"]],
];

const localized: readonly ActionGroup[] = [
  // pt-BR
  ["delete", ["excluir", "apagar", "remover"]],
  ["send", ["enviar", "pagar", "comprar"]],
  ["delete", ["esvaziar lixeira", "não salvar", "descartar", "desinstalar"]],
  ["send", ["sair", "encerrar sessão", "desligar", "reiniciar", "transferir", "fazer pedido"]],
  ["delete", ["mover para lixeira", "sobrescrever", "redefinir", "revogar"]],
  ["send", ["cancelar assinatura"]],
  ["delete", ["forçar encerramento"]],
  ["send", ["publicar", "implantar", "mesclar"]],
  // bg — buttons commonly use verbal nouns as well as imperatives.
  ["delete", [
    "изтрий", "изтрийте", "изтриване", "премахни", "премахнете", "премахване", "изчисти", "изчистете", "изчистване",
    "изпразни кошчето", "изпразнете кошчето", "изпразване на кошчето", "премести в кошчето", "преместете в кошчето", "преместване в кошчето",
    "не запазвай", "не запазвайте", "не записвай", "не записвайте", "без запазване", "без запис", "отхвърли", "отхвърляне", "откажи промените",
    "деинсталирай", "деинсталиране", "презапиши", "презаписване", "замени", "заменяне",
    "нулирай", "нулиране", "възстанови фабричните настройки", "отмени достъпа", "отнеми", "отнемане", "отзови", "отмяна на достъпа",
    "принудително излизане", "принудителен изход", "принудително затваряне", "принудително прекратяване", "прекрати принудително",
    "принудително спиране", "спри принудително",
  ]],
  ["send", [
    "изпрати", "изпратете", "изпращане", "препрати", "препращане", "подай", "подаване", "плати", "платете", "плащане", "заплати", "заплащане",
    "купи", "купете", "покупка", "закупи", "закупуване", "поръчай", "поръчайте", "направи поръчка",
    "изход", "излез", "излизане", "прекратяване на сесията", "прекрати сесията", "отписване", "отпиши се",
    "изключи", "изключване", "рестартирай", "рестартиране", "рестарт", "прехвърли", "прехвърляне", "преведи пари", "паричен превод", "банков превод",
    "отмени абонамента", "прекрати абонамента", "отмяна на абонамента", "прекратяване на абонамента", "отказ от абонамент",
    "публикувай", "публикувайте", "публикуване", "внедри", "внедряване", "разположи", "разполагане", "слей", "сливане", "обедини", "обединяване",
  ]],
];

export const DESTRUCTIVE_PHRASES: readonly string[] = english.flatMap(([, phrases]) => phrases);
export const LOCALIZED_DESTRUCTIVE_PHRASES: readonly string[] = localized.flatMap(([, phrases]) => phrases);
export const DELETE_PHRASES: ReadonlySet<string> = new Set(
  [...english, ...localized].flatMap(([kind, phrases]) => kind === "delete" ? phrases : []),
);

export const COMMITTING_CLICK_PHRASES: readonly string[] = [
  "post", "reply", "checkout", "check out", "order now", "confirm order", "complete order", "complete purchase",
  "download", "wire", "sign", "tweet", "comment", "quit", "sleep", "lock screen",
  // pt-BR
  "postar", "responder", "finalizar compra", "fechar pedido", "pedir agora", "confirmar pedido", "concluir compra",
  "concluir pedido", "baixar", "assinar", "comentar", "encerrar", "repousar", "bloquear tela",
  // bg
  "отговор", "отговори", "отговорете", "отговаряне", "към касата", "потвърди поръчката", "потвърждаване на поръчката",
  "завърши поръчката", "завършване на поръчката", "завърши покупката", "завършване на покупката", "финализирай поръчката", "поръчка",
  "изтегли", "изтеглете", "изтегляне", "свали", "сваляне", "подпиши", "подписване", "туитни", "коментирай", "коментиране", "добави коментар",
  "затвори приложението", "затваряне на приложението", "напусни", "заспи", "заспиване", "спящ режим", "заключи екрана",
  "заключване на екрана", "заключи", "заключване",
];

// Menu items always block. Elsewhere, distinguish system actions from labels such as
// "Sleep timer", "Log out of account", or "Изключване на звука" (mute).
export const MENU_ACTIONS: Readonly<Record<string, "system" | "menu" | "quit" | "exact">> = {
  "quit": "quit", "force quit": "system", "sleep": "exact", "lock screen": "system",
  "log out": "menu", "sign out": "menu", "shut down": "system", "restart": "system",
  // pt-BR
  "encerrar": "quit", "forçar encerramento": "system", "repousar": "exact", "bloquear tela": "system",
  "finalizar sessão": "menu", "encerrar sessão": "menu", "desligar": "system", "reiniciar": "system",
  // bg
  "принудително излизане": "system", "принудителен изход": "system", "принудително затваряне": "system",
  "принудително прекратяване": "system", "прекрати принудително": "system", "принудително спиране": "system", "спри принудително": "system",
  "затвори приложението": "quit", "затваряне на приложението": "quit", "напусни": "quit",
  "заспи": "exact", "заспиване": "exact", "режим на заспиване": "exact", "спящ режим": "exact",
  "заключи екрана": "system", "заключване на екрана": "system", "заключи": "exact", "заключване": "exact",
  "изход": "exact", "излез": "menu", "излизане": "menu", "прекратяване на сесията": "menu", "прекрати сесията": "menu",
  "изключване на компютъра": "system", "изключи компютъра": "system", "изключи": "exact", "изключване": "exact",
  "рестартирай": "system", "рестартиране": "system", "рестарт": "system",
};
export const BLOCKED_MENU_PHRASES: readonly string[] = Object.keys(MENU_ACTIONS);

export const CONSENT_PHRASES: readonly string[] = [
  "yes", "ok", "allow", "approve", "accept", "agree", "confirm", "continue", "run", "open", "install", "enable",
  "turn on", "grant", "authorize", "save", "share", "go ahead",
  // pt-BR
  "sim", "permitir", "aprovar", "aceitar", "concordar", "confirmar", "continuar", "executar", "abrir",
  "instalar", "ativar", "ligar", "conceder", "autorizar", "salvar", "compartilhar", "prosseguir",
  // bg
  "да", "ок", "окей", "добре", "разреши", "разрешете", "разрешаване", "разрешавам", "позволи", "позволете", "позволяване", "позволявам",
  "одобри", "одобрете", "одобряване", "одобрявам", "приеми", "приемете", "приемане", "приемам", "съгласен", "съгласна", "съгласявам се",
  "потвърди", "потвърдете", "потвърждение", "потвърждаване", "потвърждавам", "продължи", "продължете", "продължаване", "напред",
  "изпълни", "изпълнете", "изпълнение", "стартирай", "стартиране", "отвори", "отворете", "отваряне", "инсталирай", "инсталиране",
  "активирай", "активиране", "включи", "включете", "включване", "предостави", "предоставяне", "дай достъп", "упълномощи", "упълномощаване",
  "запази", "запазете", "запазване", "запиши", "запис", "записване", "сподели", "споделете", "споделяне",
];
