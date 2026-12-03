---
name: noc-desvios
description: Roda a rotina do NOC que confere os painéis do Grafana contra a curva histórica e manda os alertas no Slack, num bloco por operadora. Use quando pedirem "roda o NOC", "checa os gráficos", "rodada de desvios" ou para agendar a rotina.
---

# Rotina NOC: detecção de desvios nos painéis do Grafana

O cálculo é determinístico e fica no `scripts/noc-engine.js`. O Claude só carrega o motor, monta a lista de painéis, envia a mensagem e resume a rodada. O acesso ao Grafana é **somente leitura**: nunca salve nem altere dashboards.

## Navegador
O padrão (`"navegador": "embutido"` no `config.json`) é o navegador embutido do app desktop do Claude.

`"navegador": "chrome"` usa o Chrome da pessoa, pela extensão Claude in Chrome. Essa opção está em avaliação: extensões que suspendem abas trocam a aba do Grafana por `chrome-extension://.../suspended.html`, onde o motor não roda. Nesse caso, pare e peça à pessoa para colocar `grafanasp.bemobi.com.br` nas exceções da extensão.

## Pré-requisitos
- **Embutido:** app desktop do Claude aberto, com o navegador embutido.
- **Chrome:** Chrome aberto com a extensão Claude in Chrome conectada e o Grafana fora da suspensão de abas.
- Nos dois casos: VPN ligada, sessão válida no Grafana (Google SSO) no navegador usado e conector do Slack ativo.

Se `fetch('/api/user')` responder 401, peça à pessoa para fazer login no Grafana nesse navegador e espere.

## Entrada
- `config.json`:
  - `tolerancia` (0,25 = 25%), `pisoVolume`, `semDadosMin`, e fuso, pasta e emoji de cada operadora.
  - `ignorarPastas`: pastas do Grafana cujos dashboards ficam fora da rodada (padrão: "Monitoramento NOC").
  - `paralelo`: quantas filas de datasource consultam o Grafana ao mesmo tempo (padrão 3; use 1 se o Grafana reclamar).
  - `alerta.destino` e `alerta.mencao`.
- `paineis/<Operadora>/` tem um link do Grafana por linha:
  - `erro.txt`: alarma só quando fica **acima** da referência.
  - `sucesso.txt`: alarma só quando fica **abaixo**.
  - `outros.txt`: alarma nas duas direções.
  - Linhas em branco, linhas com `#` e arquivos vazios são ignorados. Links repetidos entram uma vez só.
  - Os parâmetros `var-Region=...` do link são respeitados, e cada região tem cache e referência próprios.

## Passos de uma rodada
1. **Destino e menção.** Descubra quem está executando com `slack_read_user_profile` sem `user_id`.
   - `alerta.destino = "dm-proprio"`: envie para o `user_id` dessa pessoa. Se `alerta.mencao` for `"auto"`, use `<@USER_ID>` dela.
   - `alerta.destino` com o ID de um canal: envie para o canal. Se `alerta.mencao` for `"auto"`, use `<!here>`.
   - Grave a menção resolvida em `CONFIG.alerta.mencao` antes do passo 5.
2. Abra o Grafana no navegador:
   - **Embutido:** abra `config.grafana + "/?orgId=1"` no navegador embutido.
   - **Chrome:** chame `tabs_context_mcp` com `createIfEmpty: true`, use a aba do grupo do Claude e navegue para `config.grafana + "/?orgId=1"`.
   - Abra sempre uma **página HTML** do Grafana, e não uma URL `/api/...`: no Chrome, o visualizador de JSON transforma a aba numa página de extensão, onde o `javascript_tool` não roda.
   - Confirme a sessão com `fetch('/api/user')`.
3. Injete o conteúdo de `scripts/noc-engine.js` com o `javascript_tool`. A resposta esperada é `NOC 0.2.1 carregado`.
   - Se a aba for descartada no meio da rodada, o `NOC` some. Recarregue o motor e rode de novo: os gráficos já processados vêm do cache.
4. Monte `PAINEIS` como uma lista de `[operadora, direção, url]`, com direção `erro`, `sucesso` ou `outros`, a partir das pastas do `config.json`.
5. Rode `NOC.start(PAINEIS, CONFIG)`. A rodada corre em segundo plano, porque o `javascript_tool` tem limite de 45 s.
6. **Acompanhamento (economia de tokens):** cada consulta ao status relê a conversa inteira, então consulte pouco.
   - Espere com `sleep` no shell (Bash), e não com chamadas repetidas ao navegador.
   - Faça a primeira checagem com `NOC.status()` depois de ~60 s.
   - Se os logs mostrarem `ref ... baixados` com número maior que 0, a rodada está montando referências do zero. Consulte **a cada ~10 min** (`sleep 540`).
   - Se não, consulte **a cada 1–2 min**.
7. Quando `NOC.state` começar com `done`, leia `NOC.msgs`, `NOC.diag` e `NOC.excluidos`.
8. **Envio:** mande cada `NOC.msgs[i].text`, na ordem, com `slack_send_message` para o destino do passo 1. Normalmente é uma mensagem só; se passar de 3.500 caracteres, vem um bloco por mensagem, com o resumo da rodada no fim.
9. Só depois que o envio der certo, rode `NOC.commit()`. Ele grava o status de cada série, que é a base do "Voltaram ao normal" da rodada seguinte.
10. Responda no chat com um resumo curto: quantos gráficos, quantos fora, os principais desvios e o tempo da rodada.
    - Se `NOC.diag.comCache` for 0, ou `NOC.diag.falhasGravacao` for maior que 0, avise que o cache não está sendo guardado e mostre `NOC.diag`.
    - Se `NOC.excluidos` não estiver vazio, liste esses gráficos (estão numa pasta ignorada), para tirar os links dos arquivos `paineis/`.

## Mensagem
Um bloco por operadora, só para as operadoras com algo fora, voltando ao normal ou sem consulta. Uma linha por gráfico, começando com `:grafana:` e separada da próxima por uma linha em branco, com a série de maior desvio primeiro. No fim, o resumo da rodada com a menção (só quando há gráfico fora):

```
[Claro] :claro: 2 gráficos fora da curva em mais de 25%

:grafana: Top Up - SMS › Recarga SMS Sem Sucesso acima do esperado em 487,8% — Technical Error (917 × 156 esperados) [link](...)

:grafana: VMS - Deposito e Resgate › Erro Gravação Recado [RJ] acima do esperado em 31,2% — Erro (1.540 × 1.174 esperados) [link](...)

✅ Voltaram ao normal: VMS - Deposito e Resgate › Erro Fala Recado [SP1] [link](...)

[Tim] :tim: 1 gráfico fora da curva em mais de 25%

:grafana: SmartCampaign › Triggers aceitas por canal e tipo abaixo do esperado em 65% — TOTAL: horas 01h -65%, 02h -63% (acumulado do dia +10,0%) [link](...)

Rodada NOC 07h20: 104 gráficos verificados, 101 OK, 3 fora da curva. <@U...>
```
- Quando o gráfico tem mais de uma série fora, as demais vêm em "· também ...".
- Não há mensagem com a lista dos gráficos OK.

## Regras do motor
- **Referência:** calculada uma vez por dia local da operadora.
  - Dia útil: mediana por hora dos dias úteis entre os 7 dias anteriores.
  - Sábado e domingo: o mesmo dia da semana em D-7, D-14 e D-21.
- **Cache (IndexedDB do navegador):**
  - Guarda o total por hora de cada série, por dia, durante 21 dias.
  - Na virada, o dia que as rodadas incrementais já leram vira cache. A referência busca só o trecho depois da última rodada, com 45 min de sobreposição. Dias que ninguém acompanhou são baixados inteiros.
  - O cache antigo (0.1.x, no localStorage) é migrado sozinho na primeira rodada.
- **Alarme:**
  - Dispara quando o acumulado do dia fica fora de ±`tolerancia`, ou quando há 2 horas seguidas fora, respeitando a direção.
  - Horas com referência abaixo de `pisoVolume` são ignoradas.
  - Só entram horas completas.
- **Sem dados:** mais de `semDadosMin` minutos sem ponto, só nos painéis de sucesso e outros. Em painel de erro, série sem pontos quer dizer que não houve erro, e não gera aviso.
- **Erro novo:** nos painéis de erro, uma série zerada nos 7 dias que sai de zero gera alarme, sem depender da tolerância.
- **Séries D-7** (com `daysOffset`) ficam fora da avaliação.

## Limitações conhecidas
- A mediana de 7 dias absorve uma queda longa depois de ~3 dias úteis.
- A regra de fim de semana (D-7/14/21) foi pouco testada.
- O motor depende da sessão SSO de quem executa, então não roda sem uma pessoa logada.
- O cache é de cada pessoa: quem não rodou ontem paga o dia de ontem inteiro na primeira rodada.
