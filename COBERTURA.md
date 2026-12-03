# Gráficos cobertos

Lista da versão 0.2.1: **104 gráficos**. Os links estão em `paineis/<Operadora>/`.

Os 70 gráficos dos dashboards da pasta "Monitoramento NOC" do Grafana saíram da rodada na 0.2.0: Claro - Services Overview 2, Claro - TopUp & VMS Overview, Tim - Services Overview e Vivo - Services Overview. Além de tirar os links, o `config.json` ignora essa pasta (`ignorarPastas`), então um link dela colado por engano também fica de fora.

A direção define quando o gráfico alarma:

- **Erro:** alarma se subir.
- **Sucesso:** alarma se cair.
- **Outros:** alarma nas duas direções.

| Operadora | Erro | Sucesso | Outros | Total |
|---|---|---|---|---|
| Claro | 23 | 27 | 0 | 50 |
| ClaroCA | 1 | 4 | 0 | 5 |
| Tim | 3 | 12 | 1 | 16 |
| Vivo | 8 | 25 | 0 | 33 |
| **Total** | **35** | **68** | **1** | **104** |

As regiões da Claro são BASE, CO, MG, NE, NO, PRSC, RJ, RS, SP1 e SP2. Cada uma é um gráfico próprio, com referência própria.
