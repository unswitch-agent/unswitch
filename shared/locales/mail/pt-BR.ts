import type { mail as en } from "./en.ts";

export const mail = {
  "mail.send.notSent": "Não enviado",
  "mail.send.notConfirmed": "Não confirmado",
  "mail.send.probablyNot": "Provavelmente não enviado",
  "mail.send.found": "Enviado. O servidor de e-mail não confirmou, mas a mensagem está em Enviados.",

  "mail.send.signIn": "O servidor de e-mail recusou o acesso. Reconecte esta conta em Conexões.",
  "mail.send.recipients": "O servidor de e-mail não aceitou nenhum dos endereços. Veja se há erros de digitação.",
  "mail.send.sender": "O serviço de e-mail não permite que esta conta envie por este endereço.",
  "mail.send.blocked": "O serviço de e-mail bloqueou esta mensagem. A causa costuma ser um arquivo anexado ou algo no texto.",
  "mail.send.size": "A mensagem é grande demais para este serviço de e-mail. Tire um arquivo ou parte do texto.",
  "mail.send.limit": "Esta conta atingiu um limite de envio do serviço de e-mail. Espere um pouco ou envie para menos pessoas.",
  "mail.send.later": "O serviço de e-mail não pode receber a mensagem agora. Tente de novo em alguns minutos.",
  "mail.send.refused": "O serviço de e-mail recusou esta mensagem.",
  "mail.send.connection": "Não foi possível acessar o servidor de e-mail. Verifique a internet e tente de novo.",
  "mail.send.bridge": "O Proton Mail Bridge não recebeu a mensagem. Veja se ele está aberto e conectado neste computador.",
  "mail.send.interrupted": "A conexão com o servidor de e-mail caiu antes de a mensagem passar inteira.",
  "mail.send.stopped": "O {brand} parou antes de a mensagem passar inteira, porque a permissão não foi confirmada. Algo pode ter mudado.",
  "mail.send.unconfirmed": "O servidor recebeu a mensagem inteira, mas não confirmou o envio. Veja em Enviados antes de tentar de novo.",
  "mail.send.missing": "O servidor de e-mail não confirmou o envio, e a mensagem não está em Enviados.",

  "mail.send.code": "Código do servidor de e-mail: {code}",
  "mail.send.retry": "Tentar de novo",
  "mail.send.twice": "Se o e-mail já saiu, tentar de novo envia outra cópia.",
  "mail.send.keepDraft": "Salvar como rascunho",
  "mail.send.draftKept": "Salvo em Rascunhos",
  "mail.send.connections": "Abrir Conexões",
  "mail.send.askRetry": "Envie de novo o e-mail “{subject}”, exatamente como estava.",
  "mail.send.askDraft": "Salve o e-mail “{subject}” como rascunho, com os arquivos.",
  "mail.send.noSubject": "sem assunto",
} satisfies Record<keyof typeof en, string>;
