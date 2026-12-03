# noc-desvios

Plugin do Claude (Cowork) que automatiza a conferência dos gráficos do Grafana feita pelo NOC. A cada rodada, ele lê os painéis pela API, compara cada série com a curva histórica e manda os desvios no Slack, num bloco por operadora.

> ⏱️ **Tempo de execução (104 gráficos)**
>
> | Rodada | Tempo estimado |
> |---|---|
> | **Primeira vez na máquina** (sem cache: baixa 7 dias por gráfico) | ~1h (a confirmar) |
> | **Primeira do dia**, quando houve rodadas ontem (só o trecho depois da última rodada) | poucos minutos (a confirmar) |
> | Primeira do dia sem rodadas ontem | ~15 min (a confirmar) |
> | Seguintes (incremental) | poucos minutos |
>
> A referência vira na virada do dia local de cada operadora: às 00h de Brasília, e às 03h de Brasília para a ClaroCA (GMT-6). O cache fica no IndexedDB do navegador de cada pessoa (21 dias, limpeza automática).

## Como funciona
1. O Claude abre o Grafana no navegador embutido do app desktop, usando a sua sessão SSO, e carrega o `scripts/noc-engine.js`.
2. **Referência:** o motor calcula uma referência por dia e guarda em cache. Em dia útil é a mediana por hora dos dias úteis da semana anterior. No fim de semana é o mesmo dia em D-7, D-14 e D-21.
3. **Alarme:** dispara quando o acumulado do dia sai de ±25%, ou quando há 2 horas seguidas fora. Horas com menos de 100 de volume são ignoradas. Também avisa quando uma série de sucesso fica mais de 40 min sem dados e quando aparece erro numa série que estava zerada.
4. **Envio:** uma mensagem por rodada, com um bloco por operadora e uma linha por gráfico fora da curva (começando com :grafana:, separadas por uma linha em branco). No fim, o resumo da rodada com a menção.

## Estrutura
```
.claude-plugin/plugin.json   manifesto
skills/noc-desvios/SKILL.md  passo a passo da rotina para o Claude
scripts/noc-engine.js        motor (somente leitura no Grafana)
config.json                  tolerância, piso, sem dados, fusos, emojis, pastas ignoradas, navegador, destino do alerta
paineis/<Operadora>/         erro.txt (alarma se subir), sucesso.txt (se cair), outros.txt (nas duas direções, opcional)
COBERTURA.md                 gráficos cobertos, por operadora
```

## Requisitos
- App desktop do Claude, com o navegador embutido e o conector do Slack.
- VPN da   e login no Grafana.

## Uso
- **Rodar:** peça ao Claude "roda a rotina do NOC".
- **Incluir um gráfico:** cole o link do painel (com `panelId`) no arquivo da operadora e da direção certa. Linhas com `#` são comentários.
- **Mandar para um canal em vez da DM:** coloque o ID do canal em `alerta.destino`. Com `"mencao": "auto"`, a menção é `@here` no canal e o `@` de quem executa na DM.
- **Tirar uma pasta inteira do Grafana da rodada:** inclua o nome em `ignorarPastas`.

## Versões
- **0.2.1:**
  - Painéis de erro não geram mais "sem dados" (erro sem pontos = sem erro).
  - Mensagem com uma linha em branco entre os gráficos, e cada linha começando com :grafana:.
- **0.2.0:**
  - Cache no IndexedDB, com migração automática do localStorage. Na 0.1.1, o localStorage estourava a cota e a referência era refeita todo dia (~2 h).
  - Na virada, o dia acompanhado pelas rodadas incrementais vira cache, e só o trecho depois da última rodada é buscado.
  - Consultas em paralelo por datasource (`paralelo`, padrão 3).
  - Os 70 gráficos da pasta "Monitoramento NOC" saíram da rodada: de 174 para 104. A pasta também é ignorada pelo `config.json` (`ignorarPastas`).
  - Tolerância de 25%.
  - Mensagem nova: um bloco por operadora, uma linha por gráfico, resumo e menção no fim.
  - Diagnóstico do cache e dos gráficos mais lentos em `NOC.diag`.
  - Opção de rodar no Chrome (`"navegador": "chrome"`), em avaliação. O padrão continua sendo o navegador embutido.
- **0.1.1:** cache da referência por dia, guardando 21 dias com limpeza automática. A primeira rodada do dia em dia útil caiu de ~1h40 para ~20–25 min. A skill passou a acompanhar a rodada com menos consultas (a cada ~10 min quando monta a referência), o que corta o consumo de tokens em ~10 vezes. Nova opção `rebuscarDiaRecente` no `config.json`.
- **0.1.0:** primeira versão: 174 gráficos, alertas por DM.

Para atualizar o plugin instalado:
- **Claude Code:** `/plugin marketplace update noc- `, depois `/plugin update noc-desvios`.
- **App desktop:** Settings → Plugins → "…" no Noc desvios.
