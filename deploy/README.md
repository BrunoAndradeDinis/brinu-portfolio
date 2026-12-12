# Deploy na Magalu Cloud

O site é estático: o GitHub Actions faz o build e envia o `dist/` por `rsync` para uma VM na Magalu Cloud, onde o [Caddy](https://caddyserver.com) serve os arquivos com HTTPS automático (Let's Encrypt). A única parte dinâmica é o formulário: o Caddy repassa `/api/contact` a um serviço Node na mesma VM.

```
push na main ─▶ GitHub Actions (npm ci + build) ─▶ rsync ─▶ /var/www/brinu/releases/<sha>
                                                            current ─▶ release ativa ◀─ Caddy
                                                       ─▶ /var/www/brinu/contact/<sha>.mjs
                                                            current.mjs ◀─ brinu-contact (127.0.0.1:8787)
```

| Arquivo | Papel |
|---|---|
| `Caddyfile` | Domínio, `www` redirecionando para o domínio raiz, cache, compressão, 404, `/api/contact` |
| `bootstrap.sh` | Prepara a VM uma única vez (Caddy, usuário `deploy` com chave restrita, SSH só por chave, `ufw`, `fail2ban`, atualizações automáticas) |
| `contact-service.sh` | Instala o serviço de contato (Node 24, systemd, arquivo da chave, permissão de restart). Chamado pelo `bootstrap.sh`; pode rodar de novo |
| `rollback.sh` | Volta o `current` e o serviço de contato para a release anterior ou para um SHA |
| `../.github/workflows/deploy.yml` | Build e deploy a cada push na `main` (ou manual) |

## 1. Criar a VM

1. Ubuntu LTS, menor tamanho disponível, região `br-se1`, com a sua chave SSH pessoal.
2. Associe um IP público.
3. Security Group, entrada: `80/tcp` e `443/tcp` para `0.0.0.0/0`, `443/udp` (HTTP/3, opcional) e `22/tcp` só para o seu IP.

## 2. Gerar a chave de deploy

Na sua máquina, uma chave usada só pelo GitHub Actions:

```bash
ssh-keygen -t ed25519 -N "" -C "github-deploy" -f ~/.ssh/brinu_deploy
```

## 3. Preparar o servidor

```bash
scp -r deploy ubuntu@<IP>:~/
ssh ubuntu@<IP> "sudo ~/deploy/bootstrap.sh \"$(cat ~/.ssh/brinu_deploy.pub)\""
```

Confira que você ainda entra com `ssh ubuntu@<IP>` antes de fechar a sessão atual: o script desliga o login por senha.

## 4. DNS na GoDaddy

1. Um dia antes, baixe o TTL dos registros atuais para 600.
2. Apague o registro `A @` de "Parked" e qualquer Forwarding do domínio.
3. Crie:

| Tipo | Nome | Valor |
|---|---|---|
| A | `@` | IP público da VM |
| CNAME | `www` | `@` |
| CAA | `@` | `0 issue "letsencrypt.org"` (opcional) |

4. Espere `dig +short brinu.xyz` responder o IP da VM. O Caddy tenta emitir o certificado sozinho; se falhar antes do DNS propagar, rode `sudo systemctl reload caddy` depois.

## 5. Segredos no GitHub

Settings → Environments → `production` → Environment secrets:

| Segredo | Valor |
|---|---|
| `DEPLOY_HOST` | IP público da VM |
| `DEPLOY_SSH_KEY` | conteúdo de `~/.ssh/brinu_deploy` (chave privada) |
| `DEPLOY_KNOWN_HOSTS` | saída de `ssh-keyscan -t ed25519 <IP>` |

Confira a impressão digital do `ssh-keyscan` com a do servidor (`ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`) antes de salvar.

## 6. Primeiro deploy

Actions → Deploy → Run workflow. O último passo testa `/`, `/whoami/`, `/robots.txt`, uma URL inexistente (precisa dar 404) e `/api/contact`. Faça o passo 7 antes: sem o serviço respondendo, o deploy para sem trocar o site.

## 7. Serviço de contato

Esta seção cobre só a instalação. Funcionamento, alterações e solução de problemas: [`docs/resend.md`](../docs/resend.md).

O domínio `brinu.xyz` precisa estar verificado no [Resend](https://resend.com) (São Paulo, envio e recebimento), com os registros na GoDaddy: TXT `resend._domainkey`, CNAME `send`, CNAME `rsend` e MX `@`. O SPF (`v=spf1 -all`) e o `_dmarc` da raiz ficam como estão: a entrega depende só do DKIM.

1. Numa VM que já existe, instale o serviço e atualize o Caddy:

   ```bash
   scp -r deploy ubuntu@<IP>:~/
   ssh ubuntu@<IP> "sudo ~/deploy/contact-service.sh"
   ssh ubuntu@<IP> "sudo install -m 644 ~/deploy/Caddyfile /etc/caddy/Caddyfile && sudo systemctl reload caddy"
   ```

2. No Resend, crie uma chave com permissão `Sending access`, só para `brinu.xyz`.
3. Na VM, preencha a chave e o e-mail que recebe a cópia oculta de cada proposta, e reinicie:

   ```bash
   sudoedit /etc/brinu-contact.env
   sudo systemctl restart brinu-contact
   ```

O arquivo é do root, com modo 600. A chave não entra no repositório nem no GitHub. Para trocá-la, crie a nova, repita o passo 3 e apague a antiga no Resend.

Limites, em memória: 3 envios por e-mail e 5 por IP a cada hora, 20 por dia (UTC). Reiniciar o serviço zera a contagem.

## Manutenção

- Rollback para a release anterior: `ssh deploy@<IP> /var/www/brinu/rollback.sh`
- Rollback para um commit: `ssh deploy@<IP> /var/www/brinu/rollback.sh <sha>`
- Ficam as últimas 5 releases no servidor, cada uma com o seu serviço de contato.
- Formulário: `journalctl -u brinu-contact` mostra o resultado de cada envio, sem dados pessoais. `mail-error` com `http 401` ou `http 403` é problema na chave.
- Logs de acesso: `/var/log/caddy/brinu.log`. Logs do Caddy: `journalctl -u caddy`.
- Mudou o `Caddyfile`: copie para `/etc/caddy/Caddyfile` e rode `sudo systemctl reload caddy`.
- Atualizações de segurança do Ubuntu rodam sozinhas (`unattended-upgrades`). Reinicie a VM quando existir `/var/run/reboot-required`.
- IPs banidos pelo `fail2ban`: `sudo fail2ban-client status sshd`. O `22/tcp` fica aberto porque os runners do GitHub Actions não têm IP fixo; o login é só por chave.
- A CSP de scripts e estilos vem no `<meta>` gerado pelo Astro (`security.csp` em `astro.config.mjs`); o `Caddyfile` só define o que o `<meta>` não cobre (`frame-ancestors`). Script `is:inline` novo precisa entrar em `src/utils/inline-scripts.mjs`, ou o navegador bloqueia; `tests/v2-security-csp.test.mjs` falha se faltar.

## Atenções

- Anote a validade do voucher da Magalu Cloud e crie um alerta de cobrança: depois dele a VM e o IP público passam a ser cobrados.
- Ative a renovação automática do domínio na GoDaddy; a renovação do `.xyz` costuma custar mais que o primeiro ano.
- Se o domínio mudar, atualize `deploy/Caddyfile`, o smoke test do workflow, `site` em `astro.config.mjs`, `public/robots.txt` e o que está em [`docs/resend.md`](../docs/resend.md#domínio).
