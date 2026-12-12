# E-mail do formulário com o Resend

Como o formulário de [brinu.xyz](https://brinu.xyz/#contact) envia e-mail, como isso foi montado e o que fazer para mudar cada parte. Estado descrito: 12/12/2026.

- [Resumo rápido](#resumo-rápido)
- [Como funciona](#como-funciona)
- [Como foi implementado, passo a passo](#como-foi-implementado-passo-a-passo)
- [Uso no dia a dia](#uso-no-dia-a-dia)
- [Como alterar](#como-alterar)
- [Como testar](#como-testar)
- [Quando algo falha](#quando-algo-falha)
- [Voltar atrás](#voltar-atrás)

Nos comandos, `<IP>` é o IP público da VM; `brinu.xyz` também serve. Quem administra a VM entra como `ubuntu`; o usuário `deploy` é só do GitHub Actions e do rollback.

## Resumo rápido

| O quê | Onde fica |
|---|---|
| Conta e painel | [resend.com](https://resend.com), plano gratuito |
| Domínio verificado | `brinu.xyz`, região São Paulo (`sa-east-1`), envio e recebimento |
| Caixa de entrada | [Resend → Inboxes](https://resend.com/inboxes), `contato@brinu.xyz` |
| Chave da API | `brinu - envios`: permissão `Sending access`, só para `brinu.xyz` |
| Onde a chave está guardada | `/etc/brinu-contact.env` na VM, do root, modo 600. Não está no Git nem no GitHub |
| Registros de DNS | GoDaddy |
| Código do serviço | [`server/contact/`](../server/contact) |
| Serviço na VM | `brinu-contact` (systemd), em `127.0.0.1:8787` |
| Endereço público | `POST https://brinu.xyz/api/contact` |

## Como funciona

```
formulário ─▶ POST /api/contact ─▶ Caddy ─▶ brinu-contact (Node, 127.0.0.1:8787)
                                                 │ valida, confere os limites
                                                 ▼
                                            API do Resend
                                   ┌─────────────┴─────────────┐
                                   ▼                           ▼
                          aviso para contato@         confirmação para
                          (cópia oculta ao dono)         o visitante
```

Cada proposta gera dois e-mails:

| E-mail | De | Para | Responder vai para |
|---|---|---|---|
| Aviso | `site@brinu.xyz` | `contato@brinu.xyz`, com cópia oculta para `OWNER_EMAIL` | visitante |
| Confirmação | `contato@brinu.xyz` | visitante | `contato@brinu.xyz` |

O aviso sai primeiro. Se ele falhar, o visitante vê o erro e recebe um link para mandar a proposta pelo próprio e-mail. Se só a confirmação falhar, a proposta já chegou, e o visitante vê sucesso.

| Arquivo | Papel |
|---|---|
| [`server/contact/main.ts`](../server/contact/main.ts) | Lê a chave e o `OWNER_EMAIL` e sobe o serviço |
| [`server/contact/handler.ts`](../server/contact/handler.ts) | Recebe a proposta, decide a resposta e registra o resultado |
| [`server/contact/limits.ts`](../server/contact/limits.ts) | Limites de envio |
| [`server/contact/mail.ts`](../server/contact/mail.ts) | Remetentes, destinatários, textos e visual dos e-mails |
| [`server/contact/resend.ts`](../server/contact/resend.ts) | Chamada à API do Resend |
| [`src/data/contact-brief.ts`](../src/data/contact-brief.ts) | Opções, tamanhos dos campos e endereço do endpoint |
| [`src/utils/contact-brief.ts`](../src/utils/contact-brief.ts) | Validação, a mesma no navegador e no serviço |
| [`src/utils/contact-relay.ts`](../src/utils/contact-relay.ts) | Envio a partir do navegador |
| [`src/components/BountyDispatch.tsx`](../src/components/BountyDispatch.tsx) | O formulário |

### Proteções

- **Limites:** 3 propostas por e-mail e 5 por IP a cada hora, e 20 por dia (UTC). A contagem fica em memória: reiniciar o serviço, o que todo deploy faz, zera tudo.
- **Campo-armadilha:** o campo `website` é invisível para pessoas. Se vier preenchido, a proposta válida chega marcada como `[Possível spam]`, sem confirmação ao visitante; a inválida é descartada.
- **Tamanho:** corpo acima de 32 KB é recusado.
- **Domínio próprio:** proposta enviada com um e-mail `@brinu.xyz` gera o aviso, mas não a confirmação.
- **Privacidade:** o log do serviço guarda só o resultado de cada envio, sem nome, e-mail, IP nem mensagem.

## Como foi implementado, passo a passo

O formulário usava um Google Apps Script, que enviava pelo Gmail pessoal. A troca entrou pelo [PR 17](https://github.com/BrunoAndradeDinis/brinu-portfolio/pull/17). Para refazer do zero, siga esta ordem.

### 1. Domínio no Resend

1. Em [Domains](https://resend.com/domains) → **Add domain**: `brinu.xyz`, região São Paulo, com envio e recebimento ligados.
2. Crie na GoDaddy os registros que o painel mostra:

   | Tipo | Nome | Valor | Para quê |
   |---|---|---|---|
   | TXT | `resend._domainkey` | chave pública, copiada do painel | DKIM: assina os e-mails |
   | CNAME | `send` | `send.forge.rmta.net` | envio |
   | CNAME | `rsend` | `rsend-sae1.forge.rmta.net` | envio |
   | MX | `@` | `receive-sae1.forge.rmta.net`, prioridade 10 | recebimento |

3. Espere o domínio aparecer como `Verified`.

Dois registros já existiam e **devem continuar como estão**:

| Tipo | Nome | Valor |
|---|---|---|
| TXT | `@` | `v=spf1 -all` |
| TXT | `_dmarc` | `v=DMARC1; p=reject; adkim=s; aspf=s;` |

Eles mandam os outros provedores recusarem quem tentar se passar por `@brinu.xyz`. Os e-mails do Resend passam porque são assinados com o DKIM de `brinu.xyz`. Por isso, **sem o registro `resend._domainkey`, os e-mails enviados passam a ser recusados**.

O rastreamento de abertura e clique não foi configurado: os links dos e-mails vão direto para `brinu.xyz`.

### 2. Caixa de entrada

Em [Inboxes](https://resend.com/inboxes) → **Create inbox**, foi criada a `contato@brinu.xyz`. Antes de escrever código, um e-mail enviado por ela chegou ao Gmail com `dkim=pass` e `dmarc=pass`, e a resposta voltou para a caixa.

### 3. Serviço de contato

O serviço de `server/contact/` usa só o Node e o código que já existia no site. Não há SDK do Resend: é um `fetch` para `https://api.resend.com/emails`. O `npm run build:contact` junta tudo em um arquivo, `dist-contact/contact.mjs`, que roda sem `node_modules`.

### 4. Instalação na VM

O [`deploy/contact-service.sh`](../deploy/contact-service.sh) instala o Node 24, cria o serviço `brinu-contact`, o arquivo `/etc/brinu-contact.env` vazio e a permissão para o usuário `deploy` reiniciar só esse serviço. O serviço só entra no ar depois da chave (passo 5) e do primeiro deploy (passo 6):

```bash
scp -r deploy ubuntu@<IP>:~/
ssh ubuntu@<IP> "sudo ~/deploy/contact-service.sh"
```

O [`deploy/Caddyfile`](../deploy/Caddyfile) repassa `/api/contact` ao serviço:

```bash
ssh ubuntu@<IP> "sudo install -m 644 ~/deploy/Caddyfile /etc/caddy/Caddyfile && sudo systemctl reload caddy"
```

### 5. Chave da API

1. Em [API keys](https://resend.com/api-keys) → **Create API key**: permissão `Sending access`, domínio `brinu.xyz`. A chave aparece uma única vez.
2. Na VM, preencha as duas linhas, sem aspas nem espaços:

   ```bash
   ssh -t ubuntu@<IP> "sudoedit /etc/brinu-contact.env"
   ```

   ```
   RESEND_API_KEY=<chave>
   OWNER_EMAIL=<e-mail que recebe a cópia oculta>
   ```

3. Reinicie o serviço, que só lê esse arquivo ao iniciar:

   ```bash
   ssh ubuntu@<IP> "sudo systemctl restart brinu-contact"
   ```

### 6. Deploy

O [workflow de deploy](../.github/workflows/deploy.yml) publica o site e o serviço juntos, a cada push na `main`. Ele troca primeiro o serviço e confere se responde. Se não responder, volta o serviço anterior e o site fica como está.

### 7. Endereço público e desligamento do Google

`contato@brinu.xyz` passou a ser o endereço do site, do currículo em PDF e do `security.txt`. Depois de uma proposta real pelo site novo, a implantação do script `brinu-portfolio-contact-relay` foi arquivada no Google. O código dele continua no Apps Script, sem uso.

## Uso no dia a dia

- **Responder um cliente:** abra a proposta em [Inboxes](https://resend.com/inboxes) e responda por lá. Sai como `contato@brinu.xyz`.
- **Cuidado com o Gmail:** a cópia oculta serve de alerta. Responder por ela envia do seu Gmail pessoal.
- **Ver os envios:** [Emails](https://resend.com/emails) mostra cada e-mail e se foi entregue.
- **Ver o consumo:** [Settings → Usage](https://resend.com/settings/usage). O plano gratuito dá 3.000 e-mails por mês e 100 por dia. Cada proposta gasta cerca de 4: aviso, cópia oculta, recebimento na caixa e confirmação. Confira os valores atuais em [resend.com/pricing](https://resend.com/pricing).

## Como alterar

Mudanças de **código** seguem o caminho normal: branch, `npm run check`, `npm test`, PR e merge na `main`, que publica sozinho. Mudanças de **configuração** são feitas na VM, no Resend ou na GoDaddy e não precisam de deploy.

| Quero mudar | Tipo | Seção |
|---|---|---|
| A chave da API | Configuração | [Trocar a chave](#trocar-a-chave) |
| Quem recebe a cópia oculta | Configuração | [Trocar a cópia oculta](#trocar-a-cópia-oculta) |
| Texto ou visual dos e-mails | Código | [Textos e visual](#textos-e-visual-dos-e-mails) |
| Serviços, orçamentos e prazos | Código | [Opções do formulário](#opções-do-formulário) |
| Um campo novo | Código | [Campo novo](#campo-novo) |
| Limites de envio | Código | [Limites](#limites-de-envio) |
| `contato@` por outro endereço | Os dois | [Endereço de contato](#endereço-de-contato) |
| O domínio | Os dois | [Domínio](#domínio) |
| O Resend por outro provedor | Os dois | [Provedor](#provedor-de-e-mail) |

### Trocar a chave

Faça se a chave vazar ou por precaução. Nesta ordem, o formulário não para:

1. Crie a nova em [API keys](https://resend.com/api-keys): `Sending access`, só para `brinu.xyz`.
2. Troque o valor de `RESEND_API_KEY`:

   ```bash
   ssh -t ubuntu@<IP> "sudoedit /etc/brinu-contact.env"
   ```

3. Reinicie e confira se responde `active`:

   ```bash
   ssh ubuntu@<IP> "sudo systemctl restart brinu-contact && sleep 2 && systemctl is-active brinu-contact"
   ```

4. Envie uma proposta de teste pelo site. `active` só prova que o serviço subiu, não que a chave funciona.
5. Apague a chave antiga no Resend.

Nunca cole a chave em commit, issue, PR ou chat. Se a chave vazou, apague a antiga logo depois do passo 3.

### Trocar a cópia oculta

Mesmo arquivo e mesmo reinício da chave, mudando `OWNER_EMAIL`. O campo é obrigatório: vazio, o serviço não sobe. Para deixar de receber a cópia, é preciso tirar o `bcc` de `buildNotice`, em `server/contact/mail.ts`, e a leitura do `OWNER_EMAIL`, em `main.ts`.

### Textos e visual dos e-mails

Em `server/contact/mail.ts`:

| O quê | Onde |
|---|---|
| Texto da confirmação, em pt-br e en | `CONFIRMATION_COPY` |
| Assunto do aviso | `SUBJECT` e `FLAGGED_SUBJECT` |
| Nome do remetente | `NOTICE_FROM` e `CONFIRMATION_FROM` |
| Assinatura | `SIGNATURE` |
| Cores e fontes | `INK`, `PAPER`, `RED`, `MONO`, `DISPLAY` e as demais constantes |
| Estrutura visual | `confirmationHtml` |

Os rótulos da tabela ("Nome", "Serviços") e os textos do formulário ficam em `src/i18n/dictionaries.ts`, em `dispatch`. Mude sempre os dois idiomas.

Os testes comparam os e-mails com o resultado gravado em `tests/fixtures/contact-mail.json`. Depois de uma mudança intencional, regrave o arquivo e revise o `git diff` dele antes do commit:

```bash
node --input-type=module -e "
import { readFileSync, writeFileSync } from 'node:fs';
import { buildNotice, buildConfirmation } from './server/contact/mail.ts';
const file = 'tests/fixtures/contact-mail.json';
const samples = JSON.parse(readFileSync(file, 'utf8'));
for (const sample of Object.values(samples)) {
  const notice = buildNotice(sample.brief, sample.locale, sample.flagged, 'owner@example.com');
  sample.notice = { subject: notice.subject, text: notice.text };
  if (!sample.confirmation) continue;
  const mail = buildConfirmation(sample.brief, sample.locale);
  sample.confirmation = { subject: mail.subject, text: mail.text, html: mail.html };
}
writeFileSync(file, JSON.stringify(samples, null, 2) + '\n');
"
```

### Opções do formulário

1. Inclua, troque ou remova o identificador em `SERVICE_IDS`, `BUDGET_IDS` ou `DEADLINE_IDS`, em `src/data/contact-brief.ts`.
2. Ajuste o texto nos dois idiomas em `src/i18n/dictionaries.ts`, em `dispatch`. O `npm run check` acusa se faltar algum.

Formulário, validação e e-mails leem essas listas. Para mudar só o nome de uma opção, basta o passo 2. Os tamanhos mínimo e máximo dos campos ficam em `CONTACT_BOUNDS`; se mudarem, ajuste também as mensagens de erro em `dispatch.errors`, que citam os números.

### Campo novo

1. Tipos e regra em `src/utils/contact-brief.ts`: `RawContactBrief`, `ContactBrief`, `EMPTY_RAW` e `contactBriefSchema`. Se o campo puder dar erro, também `ContactField` e os códigos de erro.
2. Textos nos dois idiomas em `src/i18n/dictionaries.ts`.
3. O campo na tela, em `src/components/BountyDispatch.tsx`.
4. A linha no e-mail, em `briefRows`, em `server/contact/mail.ts`.
5. A linha no link de e-mail usado quando o envio falha, em `buildMailtoHref`.
6. Testes em `tests/v2-contact-*.test.mjs` e o arquivo gravado dos e-mails.

### Limites de envio

Em `LIMITS`, em `server/contact/limits.ts`. Ajuste o teste `limits stop the 4th per e-mail, 6th per ip and 21st per day`, em `tests/v2-contact-service.test.mjs`, e os números neste documento e no `deploy/README.md`.

O limite diário protege a cota: com cerca de 4 e-mails por proposta, 25 propostas esgotam os 100 do plano gratuito. Acima disso, mude antes o plano no Resend.

### Endereço de contato

Para trocar `contato@` por outro nome em `brinu.xyz`:

1. Crie a caixa em [Inboxes](https://resend.com/inboxes) e confirme que ela recebe e-mail. O DNS não muda.
2. Troque o endereço em:
   - `server/contact/mail.ts`: `CONTACT_ADDRESS`;
   - `src/data/profile.ts`: o tipo e o valor de `email`;
   - `public/.well-known/security.txt`;
   - testes que citam o endereço: `git grep -l "contato@" tests`.
3. Gere o currículo de novo: `npm run resume:pdf`.
4. Mantenha a caixa antiga por um tempo: currículos já enviados ainda apontam para ela.

Um remetente novo no mesmo domínio, como o `site@`, não precisa de caixa nem de DNS.

### Domínio

1. Verifique o domínio novo no Resend e crie os registros de DNS ([passo 1](#1-domínio-no-resend)).
2. Crie a caixa de entrada e uma chave para o domínio novo: a atual só envia por `brinu.xyz`.
3. Troque o endereço como na seção anterior e também:
   - `server/contact/mail.ts`: `NOTICE_FROM`, `SITE_URL` e os textos que citam `brinu.xyz`;
   - `server/contact/handler.ts`: `OWN_DOMAIN`;
   - `deploy/Caddyfile`, e copie para a VM;
   - `.github/workflows/deploy.yml`: o teste final;
   - `astro.config.mjs` (`site`) e `public/robots.txt`.
4. Procure o que sobrou: `git grep -n "brinu\.xyz"`.
5. Aponte o `A` e o `www` do domínio novo para a VM ([`deploy/README.md`](../deploy/README.md#4-dns-na-godaddy)).

### Provedor de e-mail

Só `server/contact/resend.ts` conhece a API do Resend. Para trocar, escreva outra função do tipo `SendMail`, que recebe o e-mail e o tempo limite e lança erro se o envio falhar, e use-a em `main.ts`. Depois troque os registros de DNS e o nome da variável em `/etc/brinu-contact.env`. Se a raiz do domínio passar a receber e-mail em outro lugar, como o Google Workspace, o MX muda e a caixa do Resend para de receber.

### Cuidados com o DNS

- Não apague nem edite `resend._domainkey`, `send`, `rsend` e o MX de `@`.
- Não crie um segundo registro SPF em `@`: o padrão aceita só um.
- Ao contratar outro serviço que envie como `@brinu.xyz`, configure o DKIM dele antes. Com `p=reject`, e-mail sem DKIM alinhado é recusado.

## Como testar

**No ar, sem enviar e-mail.** Não gasta cota nem limite; a resposta certa é `{"ok":false,"code":"invalid"}`:

```bash
curl -s -H 'Content-Type: application/json' -d '{}' https://brinu.xyz/api/contact
```

**No ar, completo.** Envie uma proposta pelo site com um e-mail seu que não seja `@brinu.xyz`. Confira o aviso em Inboxes e a confirmação no seu e-mail. No Gmail, "Mostrar original" deve trazer `DKIM` e `DMARC` com `PASS`.

**Na sua máquina.** O `npm run dev` não sobe o serviço, então o formulário local mostra o erro de envio. Para rodar só o serviço, com valores falsos:

```bash
npm run build:contact
RESEND_API_KEY=teste OWNER_EMAIL=teste@example.com node dist-contact/contact.mjs
```

Ele atende em `http://127.0.0.1:8787/api/contact`. Com a chave falsa, uma proposta válida responde `server-error`.

**Testes automáticos.** Nenhum chama o Resend de verdade. Os de deploy precisam de Docker, e o do currículo, de `pdftotext`:

```bash
npm run build && node --test --test-concurrency=1 tests/v2-contact-*.test.mjs
```

## Quando algo falha

Comece pelo log, que traz uma linha por tentativa:

```bash
ssh ubuntu@<IP> "sudo journalctl -u brinu-contact -n 30 --no-pager"
```

| `outcome` | Significa |
|---|---|
| `sent` | Aviso e confirmação aceitos pelo Resend. Com `own-domain`, só o aviso |
| `sent-unconfirmed` | O aviso saiu; a confirmação falhou |
| `sent-flagged` | Saiu marcado como possível spam, sem confirmação |
| `dropped-honeypot` | Descartado: campo-armadilha preenchido e dados inválidos |
| `invalid` | Dados inválidos. O teste de cada deploy gera duas linhas assim |
| `rate-limited` | Passou de algum limite |
| `mail-error` | O aviso não saiu; o motivo está em `detail` |
| `refused` | Método, formato ou tamanho não aceito |
| `unexpected` | Erro no próprio serviço |

| Sintoma | Causa provável | O que fazer |
|---|---|---|
| `mail-error` com `http 401` ou `http 403` | Chave apagada, errada ou de outro domínio | [Trocar a chave](#trocar-a-chave) |
| `mail-error` com `http 422` | O Resend recusou algum dado do e-mail | Ver o motivo em [Logs](https://resend.com/logs) |
| `mail-error` com `http 429` | Cota ou ritmo de envio do Resend | Ver [Usage](https://resend.com/settings/usage) |
| `mail-error` com `timeout` ou `network` | Resend ou rede fora | Ver [resend-status.com](https://resend-status.com) e tentar de novo |
| Formulário falha e o log não muda | Serviço parado | `sudo systemctl status brinu-contact` |
| `Missing environment variable` no log | Linha vazia em `/etc/brinu-contact.env` | Preencher e reiniciar |
| `sent`, mas o e-mail não chegou | Spam, ou recusado pelo destino | Ver o e-mail em [Emails](https://resend.com/emails) |
| `dmarc=fail` ou domínio não verificado | Registro de DNS alterado | Comparar com o [passo 1](#1-domínio-no-resend) |
| Deploy falha com "The contact service did not answer" | O serviço novo não subiu; o site antigo segue no ar | Ver o log do serviço na VM |

## Voltar atrás

```bash
ssh deploy@<IP> /var/www/brinu/rollback.sh
```

Volta o site e o serviço para a versão anterior; com um SHA no final, para aquela versão. A chave fica como está.

**Não volte para antes do commit `367d785`.** Até ali o site enviava pelo script do Google, que foi arquivado: o formulário pararia de enviar.
