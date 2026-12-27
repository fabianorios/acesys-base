# Portal de consultas Acesys

Aplicação independente para empresas clientes consultarem os cadastros do próprio Acesys. Não utiliza o agente nem o playground interno. O modo de demonstração usa somente dados **simulados**. Os fornecedores reais vêm desativados e precisam ser habilitados explicitamente. O acesso ao Firebird continua sendo somente leitura.

## Demonstração

Requer Node.js 22.13 ou superior.

```bash
cd portal-consultas
npm ci
npm run demo
```

Abra `http://127.0.0.1:3200`. A tela de login oferece contas fictícias:

| E-mail | Empresa | Perfil |
| --- | --- | --- |
| `admin@demo.local` | Distribuidora Alfa, pré-paga | Administrador: todas as permissões, usuários e auditoria |
| `alfa@demo.local` | Distribuidora Alfa, pré-paga com R$ 200,00 fictícios | Completo |
| `beta@demo.local` | Comércio Beta, pós-pago | Completo |
| `cadastral@demo.local` | Distribuidora Alfa | Somente cadastro, sem crédito e sem referências bancárias |

A senha de todas é `Demo@2026`. O modo demo escuta somente no endereço local.

- Alfa, cadastro `1532`: o mesmo CNPJ aparece como cliente e fornecedor.
- Alfa, `1533`: CPF.
- Alfa, `1534`: CNPJ alfanumérico; protestos consultados separadamente.
- Alfa, `1535`: falha simulada no Sintegra, com liberação do valor desse bloco.
- Beta, `1532`: outro cadastro, pertencente à outra empresa.

Entre como `admin@demo.local` e abra **Administração Acesys** para simular alterações da configuração global, suspensão, falhas de gravação e pagamentos recebidos pela Acesys.

Os dados ficam em `data/demo.sqlite`. Para recomeçar, pare o servidor e remova os arquivos `data/demo.sqlite*`.

## Conectar ao Firebird

Copie `config/portal.example.json` para `config/portal.json` e ajuste os nomes das tabelas e colunas. **Os nomes do exemplo são ilustrativos**, pois o esquema real do Acesys ainda não foi levantado.

Cada empresa tem sua própria conexão. Não é necessário vincular cada empresa a um cadastro no ERP AHR. A leitura dos cadastros e dos resultados usa um usuário Firebird dedicado, com permissão somente `SELECT`, em transações somente leitura. O portal recusa `SYSDBA`.

### Armazenar resultados e consumo no Acesys

1. Faça backup do banco Firebird e execute o procedimento primeiro em homologação.
2. Execute [`sql/acesys-consultas-diagnostico.sql`](sql/acesys-consultas-diagnostico.sql) como administrador. Esse arquivo somente consulta a versão do Firebird, os usuários existentes, as tabelas e as permissões. Edite uma cópia de [`sql/acesys-consultas-firebird.sql`](sql/acesys-consultas-firebird.sql), preenchendo somente a seção 0: o usuário de leitura existente em `LEITURA`, a senha de `PORTAL_RW` em `SENHA` e o identificador da instalação em `VALOR_ID`.
3. Como administrador do banco, execute o arquivo inteiro em cada instalação do Acesys:

   ```bash
   isql-fb -b -user SYSDBA -fetch_password /caminho/senha-admin -ch UTF8 localhost:/caminho/acesys.fdb -i acesys-consultas-firebird.sql
   ```

   No Windows, use o PowerShell e ajuste a pasta para a versão instalada do Firebird:

   ```powershell
   $env:FIREBIRD = "C:\Program Files\Firebird\Firebird_3_0"
   $env:FIREBIRD_MSG = "$env:FIREBIRD\firebird.msg"
   & "$env:FIREBIRD\isql.exe" -b -user SYSDBA -ch UTF8 localhost:C:\Acesys\BD\acesys.fdb -i C:\temp\acesys-consultas-firebird.sql
   ```

   Em uma ferramenta gráfica, conecte como administrador usando UTF-8 e execute o arquivo inteiro no executor de scripts, com suporte a `SET TERM`. Se a ferramenta não executar esse tipo de script, use o `isql`. Cada bloco confirma suas próprias alterações, e o arquivo de instalação não contém comandos `COMMIT`, `ROLLBACK` ou `SET TRANSACTION` ativos.

   Confira se o resultado mostra `INSTALACAO CONCLUIDA`. Apague a cópia que contém a senha depois da execução.

   Se ocorrer um erro, feche a conexão, execute o diagnóstico e corrija a causa. Depois execute novamente o arquivo inteiro. O mesmo arquivo serve para instalação, recuperação e atualização: cria somente os objetos que faltam e preserva os dados e a senha de um `PORTAL_RW` existente. Não apague tabelas já criadas. Se encontrar uma estrutura incompatível, como a versão antiga com JSON criptografado, o script para antes de alterar as tabelas.
4. Configure `fonte.armazenamento` de cada empresa, como em [`config/portal.example.json`](config/portal.example.json), e defina as credenciais separadas no ambiente.
5. Inicie o portal. Antes de gerar um orçamento e antes de confirmar uma consulta, ele verifica a conexão, as tabelas, a identidade da instalação e as permissões.

O script cria `PORTAL_INSTALACAO`, `PORTAL_RESULTADOS`, `PORTAL_CONSUMO_MENSAL`, `PORTAL_VERSOES` e `PORTAL_CONSUMO_DETALHADO`. `PORTAL_INSTALACAO` identifica a instalação, e os dois usuários do portal recebem somente `SELECT` nessa tabela. Se o portal já usa outra tabela ou view de identidade, informe os nomes dela em `TABELA_ID` e `COLUNA_ID`, na seção 0. Os valores devem corresponder a `fonte.mapeamento.identidade` na configuração do portal. O usuário `PORTAL_RW` pode inserir resultados, consumo detalhado e registros de histórico, e inserir e atualizar o consumo mensal. Ele não pode excluir registros. Ele não recebe permissão para alterar as tabelas de cadastro. Os comandos parametrizados de inserção estão comentados no final do mesmo arquivo. O portal não cria tabelas nem executa o script de instalação.

Os resultados e o histórico das consultas são gravados no Acesys como JSON legível em UTF-8, para que a Acesys possa validá-los diretamente no Firebird. `PORTAL_CONSUMO_DETALHADO` guarda uma linha por consulta, tipo e fornecedor, e linhas separadas para os estornos. O consumo mensal também pode ser lido por SQL. O final do script traz exemplos dessas consultas. Esses dados ficam no Acesys sem exclusão automática; a Acesys decide quando removê-los conforme sua própria política. Como contêm dados pessoais, conceda acesso somente a usuários autorizados e inclua essas tabelas nos backups do Firebird.

Antes da gravação, o portal mantém uma cópia criptografada na fila persistente `fila_acesys`, no banco do próprio portal. A fila sobrevive a reinicializações e é verificada a cada 15 segundos. Se o Firebird falhar, a fila repete somente a gravação, sem chamar novamente o fornecedor e sem cobrar outra vez. Após a confirmação, o conteúdo da fila é apagado e a consulta local é reduzida aos dados de controle. Sem armazenamento configurado, as novas consultas ficam desativadas.

Ao iniciar, o portal transfere automaticamente para essa fila o consumo detalhado que versões anteriores desta integração mantinham em `consumo_acesys`, soma esses registros aos totais agregados e apaga as linhas anteriores, tudo na mesma transação. Reiniciar o portal não repete a soma. Se a versão anterior desta integração já tiver criado as tabelas no Firebird, execute novamente o script SQL atual antes de iniciar esta versão.

#### Dados que permanecem no portal

| Tabela | Conteúdo |
| --- | --- |
| `fila_acesys`, `consultas_armazenamento` | Fila temporária com resultados, histórico e consumo detalhado até a confirmação do Acesys. Os identificadores e o estado das gravações concluídas permanecem, com o conteúdo vazio, para evitar gravações repetidas. |
| `consumo_agregado`, `meses_acesys` | Totais mensais por empresa, tipo de consulta, versão da configuração e fornecedor, incluindo franquias, reutilizações, falhas, estornos, valores e custos, além do número de revisão. |
| `consultas`, `orcamentos`, `resultados_acesys` | Identificadores, chaves de idempotência, empresa, usuário, cadastro para controle de acesso, datas, situação, valores cobrados por tipo, franquias, situação do estorno e referências aos dados no Acesys. Esses registros permitem repetir requisições sem cobrar novamente, aplicar limites e fazer estornos. O orçamento local fica vazio após a gravação. |
| `lancamentos`, `empresas`, `financeiro_registros`, `cobrancas`, `pagamentos` | Saldos, reservas, lançamentos da carteira, pagamentos e estornos dos clientes finais, administrados pela Acesys no portal. |
| `faturamento_acesys`, `cobrancas_acesys`, `eventos_globais`, `eventos` | Resumos mensais agregados enviados ao ERP AHR, cobranças recebidas do ERP e identificadores dos eventos já processados. |
| `cache` | Referências temporárias aos resultados no Acesys, com data e fornecedor, para reutilização. Expiram em 24 horas ou, para `receita_cnpj_base`, em 7 dias. |

Consultas em andamento e orçamentos ainda não utilizados mantêm temporariamente os dados necessários à execução. As tentativas dos fornecedores ficam em `tentativas_fornecedor` durante a consulta e são enviadas ao histórico no Acesys quando ela termina. O portal também mantém usuários, sessões, configurações, documentos avulsos temporários e auditoria. O modo de demonstração usa tabelas `demo_acesys_*` para simular o banco do Acesys.

Para estornar uma consulta, o portal lê o consumo detalhado no Acesys ou na fila pendente. Se não conseguir ler os dados, ou se o total divergir do valor cobrado, o estorno não é realizado.

O mapeamento exige:

- `identidade`: tabela com uma única linha que identifica a instalação. Se o valor for diferente do esperado, nenhuma informação é retornada. Quando o Acesys não tiver essa informação, use a tabela `PORTAL_INSTALACAO` criada pelo script de armazenamento.
- `fontes`: uma ou mais tabelas ou views de clientes e fornecedores.
- `campos`: correspondência entre os campos do portal e as colunas do Acesys. `numero`, `documento` e `nome` são obrigatórios.
- `filtros`: filtros opcionais de empresa ou filial, aplicados a cada fonte.

Opções de cada fonte:

- `formato_documento`: `normalizado` (padrão), `formatado` ou `ambos`. A busca compara valores exatos, preservando o uso de índices.
- `documento_busca`: coluna alternativa para pesquisar o documento, caso exista uma coluna normalizada separada.
- `numero_tipo`: `texto` (padrão) ou `inteiro`.
- Referências comerciais e bancárias podem vir de uma coluna em `campos` ou de uma tabela relacionada, conforme o exemplo de fornecedores.

A combinação de fonte, número e filial deve identificar um único cadastro. A busca retorna até 20 cadastros. Cada leitura tem limite de 5 segundos e cada empresa admite até 2 leituras simultâneas.

Defina as credenciais no ambiente, sem gravá-las no JSON:

```bash
export PORTAL_CONFIG=./config/portal.json
export PORTAL_FB_EXEMPLO_USER='portal_ro'
export PORTAL_FB_EXEMPLO_PASSWORD='...'   # fornecer pelo ambiente seguro
export PORTAL_ERP_SECRET='...'            # segredo aleatório com pelo menos 32 caracteres

PORTAL_USER_PASSWORD='...' npm run criar-usuario -- usuario@empresa.example empresa-exemplo administrador
npm start
```

O perfil pode ser `administrador`, `completo` ou `cadastral`. Crie o primeiro administrador pelo comando acima; ele poderá convidar os demais usuários. Uma empresa nova permanece bloqueada para consultas até receber sua primeira configuração do ERP AHR.

| Variável | Padrão | Uso |
| --- | --- | --- |
| `PORTAL_HOST` | `127.0.0.1` | Endereço de escuta |
| `PORTAL_PORT` | `3200` | Porta |
| `PORTAL_DB` | `data/portal.sqlite` ou `data/demo.sqlite` | Banco SQLite do portal |
| `PORTAL_CONFIG` | — | Arquivo JSON das empresas |
| `PORTAL_ERP_SECRET` | — | Segredo compartilhado com o ERP AHR |
| `PORTAL_SECURE_COOKIES` | `false` | Use `true` atrás de HTTPS |

Execute um único processo por banco, tanto com SQLite quanto com PostgreSQL.

## Receber configuração do ERP AHR

`POST /api/v1/interno/erp/eventos`

Cabeçalhos:

- `Content-Type: application/json`
- `X-Integracao-Timestamp`: data ISO 8601 com fuso horário. A diferença máxima aceita é de 5 minutos.
- `X-Integracao-Assinatura`: HMAC-SHA256 hexadecimal de `timestamp + "." + corpo bruto`, usando `PORTAL_ERP_SECRET`.

Exemplo de corpo: [`config/evento-erp.example.json`](config/evento-erp.example.json).

Para enviar um evento assinado:

```bash
PORTAL_ERP_SECRET='...' node scripts/enviar-evento-erp.mjs config/evento-erp.example.json
```

O portal usa a versão 2 do contrato de integração. O ERP AHR envia `global.configuracao_alterada`, com a configuração de cada tipo de serviço: ativação, fornecedor, fornecedor alternativo, custo, preço final e participação da Acesys. A mesma configuração vale para todas as empresas, inclusive as novas. Nessa integração, `erp_cliente_id` identifica a **Acesys**, que é a pagadora da AHR.

- Serviços ausentes, desativados, incompletos ou sem suporte no portal ficam indisponíveis. Sem configuração global, nenhuma consulta nova é liberada.
- O portal guarda todas as versões. Para cada instante, vale a versão com a maior data de início de vigência que já começou; em caso de empate, vale a de maior número.
- Cada orçamento e cada consulta registram no Acesys a versão usada. Se a versão mudar antes da confirmação, o usuário precisa gerar outro orçamento.
- O portal também consulta a configuração a cada minuto. Se o ERP estiver indisponível, continua usando a última configuração válida.
- Limites e franquias globais são aplicados separadamente a cada cliente final.
- Eventos repetidos não são aplicados novamente. Configurações antigas por cliente são ignoradas.
- `vigencias_fiscais` define a tributação por data. O portal usa a última vigência cujo `inicio` seja menor ou igual à data da consulta, no horário de Brasília, preservando a redução de CBS e IBS de cada serviço. Os dados fiscais ficam registrados no orçamento e na consulta armazenados no Acesys. Consultas confirmadas mantêm os dados originais. Quando a vigência muda, o portal atualiza as estimativas de crédito; se faltarem dados para estimar um crédito, o valor fica `null`. O ERP AHR calcula os tributos definitivos no fechamento.

### Novos tipos de serviço criados no ERP AHR

O ERP AHR pode criar serviços com códigos no formato `^[a-z][a-z0-9_]{0,49}$`. Criar ou ativar um código novo no ERP não cria uma integração no portal. Antes de ativar o serviço no ERP, configure uma integração compatível no arquivo indicado por `PORTAL_PROVIDERS_CONFIG` e reinicie o portal.

Há duas formas:

1. **Reutilizar uma consulta existente.** Informe em `novos_produtos` qual serviço existente será usado como `base`:

   ```json
   {
     "novos_produtos": {
       "serasa_adicional": { "base": "serasa", "descricao": "Consulta adicional ao Serasa" }
     }
   }
   ```

2. **Configurar uma API HTTP.** Adicione o novo código em `fornecedores.<fornecedor>.consultas`, seguindo o mapeamento da seção [Fornecedores reais](#fornecedores-reais).

Depois, use exatamente o mesmo código no ERP AHR e escolha um fornecedor que atenda esse serviço. Se houver fornecedor alternativo, ele também precisa atender o serviço. O portal mostra o nome recebido do ERP e registra o consumo sob o novo código.

Sem integração compatível, o portal salva a configuração, mantém esse serviço indisponível e não cobra por ele. O painel **Administração Acesys** identifica o serviço como não suportado. A resposta do portal ao ERP inclui `produtos_indisponiveis`, com o código e o motivo `SEM_INTEGRACAO_COMPATIVEL`. A versão atual do ERP AHR ainda não exibe esse campo; por isso, a equipe deve conferir o painel do portal antes de ativar novos serviços no ERP.

Por padrão, novos serviços são tratados como consultas de crédito e ficam restritos aos perfis `completo` e `administrador`. Para liberar um serviço cadastral ao perfil `cadastral`, defina `"credito": false` em `novos_produtos`. Um serviço baseado em uma consulta cadastral existente herda essa permissão. Se o ERP classificar o novo serviço como crédito, ele continua restrito. Os campos opcionais `nome`, `descricao` e `tipo` (`cpf` ou `cnpj`) também podem ser definidos em `novos_produtos`.

## Faturamento

A AHR cobra mensalmente somente a Acesys. A Acesys cobra o preço final do cliente, retém sua participação percentual e paga o restante à AHR.

Depois do fim de cada mês, no horário de Brasília, o portal lê o consumo mensal no Firebird e envia um único `consumo.resumo` com `contrato: 2` para `${PORTAL_ERP_URL}/api/integracoes/portal/eventos`. Os totais são agregados entre todas as empresas por produto, versão da configuração e fornecedor. O envio não contém resultados, dados pessoais, identificadores de clientes finais ou de consultas, nem carteiras.

Resultados reutilizados sem cobrança e consultas que falharam não entram na quantidade cobrada. Estornos entram no mês em que ocorreram. Se houver gravações pendentes, o fechamento aguarda sua conclusão.

A integração é habilitada por `PORTAL_ERP_URL`. O envio usa uma fila persistente e é assinado com `PORTAL_TO_ERP_SECRET`, se definido, ou `PORTAL_ERP_SECRET`. Falhas são repetidas automaticamente, com intervalo crescente de 5 segundos até 1 hora, mantendo o mesmo identificador e conteúdo. Uma resposta 409 interrompe o envio até um novo reenvio solicitado.

O ERP informa cobranças, pagamentos, cancelamentos, estornos e NFS-e da fatura da Acesys com `contrato: 2`. Esses eventos não alteram o saldo dos clientes finais. Eventos financeiros antigos, sem `contrato`, continuam sendo aceitos para cobranças da integração anterior.

### Cobrança dos clientes finais pela Acesys

A Acesys cobra mensalmente todos os clientes finais no modelo pós-pago. Isso vale para empresas novas e existentes, inclusive as que antes usavam pré-pago. O cliente não precisa de saldo, e o portal não oferece novas recargas nesse modelo. As consultas continuam sujeitas aos limites globais diários, mensais e por serviço, além dos limites de cada usuário.

Opcionalmente, `cobranca_local` define o meio de pagamento, o vencimento e um limite de crédito adicional:

```json
"cobranca_local": { "modalidade": "pos_pago", "meio": "boleto", "limite_credito_centavos": 50000, "dia_vencimento": 10 }
```

Sem `limite_credito_centavos`, valem somente os limites globais e os limites dos usuários. Configurações anteriores com `"modalidade": "pre_pago"` continuam sendo aceitas, mas as novas consultas usam pós-pago. Saldos, lançamentos, recargas e consultas anteriores são preservados. O estorno de uma consulta pré-paga antiga devolve o valor ao saldo pré-pago anterior; a Acesys deve acertar esse saldo com o cliente. O estorno de uma consulta pós-paga já paga gera crédito para o próximo fechamento. `PORTAL_ACESYS_INSTRUCOES_PAGAMENTO` define as instruções de pagamento exibidas ao cliente.

Defina `PORTAL_ACESYS_OPERADORES` com os e-mails, separados por vírgula, dos usuários da equipe Acesys. Esses usuários veem **Administração Acesys**, onde podem acompanhar o faturamento, confirmar pagamentos recebidos e estornar consultas. O perfil `administrador` de uma empresa cliente não concede esse acesso.

Com o servidor SQLite parado, ou no PostgreSQL, a equipe também pode usar:

```bash
node src/server.mjs confirmar-pagamento EMPRESA COBRANCA_ID PAGAMENTO_ID
node src/server.mjs estornar-consulta EMPRESA CONSULTA_ID "Motivo do estorno"
node src/server.mjs fechar-mes AAAA-MM
node src/server.mjs reenviar-acesys
```

Ao atualizar uma instalação anterior, instale as tabelas no Firebird e configure a gravação antes de iniciar esta versão. Eventos antigos ainda não enviados ao ERP são cancelados; confira essas cobranças antigas e administre-as pela Acesys. Os resultados anteriores continuam disponíveis até o fim do prazo de retenção.

## Usuários e autenticação em duas etapas

| Perfil | Permissões |
| --- | --- |
| `administrador` | Todas as consultas, faturamento, convites, gerenciamento de usuários e auditoria da própria empresa |
| `completo` | Consultas cadastrais e de crédito e faturamento |
| `cadastral` | Somente consultas cadastrais, sem dados financeiros da empresa |

O administrador cria convites válidos por 7 dias e de uso único. O portal gera um link para o administrador enviar à pessoa convidada; não há envio automático de e-mail. É possível definir limites diários e mensais por usuário e restringir um usuário não administrador a um único cadastro. Usuários restritos veem somente as próprias consultas e não acessam o faturamento.

A autenticação em duas etapas usa TOTP, com intervalo de 30 segundos e 6 dígitos. Na ativação, o portal mostra 10 códigos de recuperação de uso único. Um código já utilizado não é aceito novamente. Em produção, ela é obrigatória para `administrador` e `completo`. Na demonstração, é opcional. O administrador pode redefinir a autenticação de outro usuário da mesma empresa.

## Fornecedores reais

Habilite os fornecedores com uma lista separada por vírgulas:

```bash
export PORTAL_PROVIDERS=minhareceita,opencnpj,bigdatacorp,getbyte,directdata,apibrasil
```

| Identificador | Produtos | Credenciais | Documentação |
| --- | --- | --- | --- |
| `minhareceita` | `receita_cnpj_base` | Nenhuma | [Minha Receita](https://minhareceita.org/) |
| `opencnpj` | `receita_cnpj_base` | Nenhuma | [OpenCNPJ](https://opencnpj.org/) |
| `bigdatacorp` | `receita_cnpj`, `receita_cpf`, `sintegra`, `quod`, `boa_vista` | `PORTAL_BIGDATACORP_ACCESS_TOKEN`, `PORTAL_BIGDATACORP_TOKEN_ID` | [BigDataCorp](https://docs.bigdatacorp.com.br/plataforma/reference/ondemand-receita-federal-situacao-cnpj) |
| `getbyte` | `serasa`, `quod`, `boa_vista` (somente CPF), `protestos` | `PORTAL_GETBYTE_API_KEY` | [getByte Serasa](https://getbyte.co/apis/restricoes-serasa), [Quod](https://getbyte.co/apis/restricoes-quod), [Boa Vista](https://getbyte.co/apis/restricoes-boa-vista), [protestos](https://getbyte.co/apis/consulta-protestos) |
| `directdata` | `protestos` | `PORTAL_DIRECTDATA_TOKEN` | [Direct Data](https://www.directd.com.br/central-de-ajuda/apis/catalogo/ProtestosOnline) |
| `apibrasil` | `spc` | `PORTAL_APIBRASIL_TOKEN` | [APIBrasil SPC](https://doc.apibrasil.io/apis/creditos/33afc274-c315-4aa6-83b6-9b3423a0a9ad) |

As APIs contratadas diretamente com Serasa, SPC Brasil, Boa Vista e Quod dependem da documentação entregue pelo fornecedor a cada contratante. Para essas integrações, use o mapeamento configurável descrito abaixo.

Cada tentativa registra fornecedor, situação, duração e custo. O fornecedor principal e seu custo vêm da configuração global do ERP AHR. O custo do fornecedor alternativo vem de `custo_alternativo_centavos`. Esses custos globais prevalecem sobre os custos locais. Se o ERP enviar `custo_alternativo_centavos: null`, o portal não usa o alternativo. Somente configurações anteriores, sem esse campo, usam o custo contratado em `PORTAL_PROVIDER_COSTS`, por exemplo:

```bash
export PORTAL_PROVIDER_COSTS='{"getbyte":{"serasa":790,"boa_vista":490}}'
```

Um fornecedor sem custo conhecido não é utilizado. Esse é o caso inicial da Boa Vista pela getByte.

O portal tenta no máximo dois fornecedores para o mesmo produto. A alternativa só é usada quando há comprovação de que a primeira chamada não foi processada: falha ao estabelecer a conexão ou resposta HTTP 401, 402, 403 ou 429. Quando o ERP informa o custo alternativo, o portal permite usar a alternativa por esse custo. Nas configurações anteriores, a alternativa não pode custar mais que o primeiro fornecedor. Em ambos os casos, `limite_custo_centavos` local define um limite explícito. Depois de três falhas consecutivas, o fornecedor fica suspenso por um minuto.

Tempo esgotado, erro 5xx ou resposta inválida deixam o bloco **em verificação**. O cliente não é cobrado por esse bloco, e o portal não repete a chamada automaticamente. O custo estimado do fornecedor permanece registrado para conferência.

- Demonstração (`--demo`): sempre simulada.
- Produção (`PORTAL_ENV=production` ou `NODE_ENV=production`): somente fornecedores reais. Se estiverem desativados, a consulta fica indisponível.
- Piloto fora de produção: mantém a simulação anterior enquanto nenhum fornecedor real estiver configurado. Use `PORTAL_PROVIDER_MODE=real` para desativar essa simulação.

Para usar outro fornecedor, copie [`config/fornecedores.example.json`](config/fornecedores.example.json), preencha conforme a documentação contratada, defina `PORTAL_PROVIDERS_CONFIG` e inclua o identificador em `PORTAL_PROVIDERS`. O exemplo é ilustrativo. Somente URLs HTTPS são aceitas.

- Cada consulta define `url`, `metodo` (`GET` ou `POST`), `parametros`, `corpo`, `cabecalhos_env`, `atualidade` e `resposta`. Para requisições diferentes por documento, use `cpf` e `cnpj` dentro do produto.
- Variáveis disponíveis: `${documento}`, `${tipo_documento}`, `${uf}`, `${data_nascimento}` e `${inscricao_estadual}`.
- `resposta.campos` relaciona os campos exibidos aos caminhos da resposta. Campos reconhecidos pela tela: `situacao`, `nome`, `data_situacao`, `uf`, `inscricao_estadual`, `score`, `quantidade_pendencias`, `valor_total_centavos`, `possui_restricao`, `possui_protestos`, `quantidade`, `titulos`.
- Informe em `falhas_antes_processamento` somente códigos que o fornecedor garanta ocorrerem antes de processar ou cobrar.
- O fornecedor e o alternativo são definidos pela configuração global do ERP AHR. As opções locais `ordem`, `ufs` e `empresas` pertencem à integração anterior e não alteram essa escolha. Opcionalmente, `ufs` dentro de uma consulta limita os estados atendidos.

## Produção

Gere a chave de criptografia e guarde-a fora do servidor de backups:

```bash
openssl rand -hex 32
```

Configure o ambiente com base em [`deploy/portal.env.example`](deploy/portal.env.example) e execute:

```bash
npm run verificar-producao
npm start
```

A produção exige criptografia, cookies seguros, segredo do ERP e configuração das empresas, e recusa o modo de demonstração. `GET /health` e `GET /api/v1/health` verificam o acesso ao banco sem expor detalhes.

### Criptografia, auditoria e retenção

Com `PORTAL_ENCRYPTION_KEY`, consultas, orçamentos, cache, cobranças, convites, documentos avulsos e segredos são armazenados com AES-256-GCM. Ao iniciar com a chave, o portal criptografa os dados antigos. Para trocar a chave, coloque a nova em `PORTAL_ENCRYPTION_KEY` e a anterior em `PORTAL_ENCRYPTION_KEYS_PREVIOUS` (separadas por vírgula) e inicie o portal. Mantenha a chave anterior enquanto houver backups ou dados antigos no Firebird gravados com ela. A demonstração cria automaticamente um arquivo `<banco>.demo-key`.

Credenciais de fornecedores e do Firebird também podem ser gravadas criptografadas no banco. Variáveis de ambiente têm prioridade sobre esses valores.

```bash
node src/server.mjs gravar-segredo PORTAL_GETBYTE_API_KEY   # informe o valor pela entrada padrão
node src/server.mjs remover-segredo PORTAL_GETBYTE_API_KEY
node src/server.mjs retencao
```

Pare o servidor SQLite antes de executar comandos de manutenção. No PostgreSQL, os comandos de manutenção podem ser executados com o servidor ativo.

Nas consultas da integração atual, o portal exclui os dados pessoais da consulta em seu próprio banco assim que o Acesys confirma a gravação. Nas consultas da integração anterior, isso ocorre após 90 dias. O portal mantém os valores necessários ao faturamento e as referências aos dados no Acesys. Consultas com gravação pendente aguardam a conclusão do envio. Essa limpeza não apaga dados do Acesys, e o portal continua carregando de lá os resultados antigos quando o usuário abre a consulta. A auditoria é mantida por 12 meses. A retenção é executada na inicialização e depois a cada hora.

### Backup e PostgreSQL

```bash
npm run backup -- /var/backups/portal-2026-12-26.enc
npm run restaurar -- /var/backups/portal-2026-12-26.enc /var/lib/portal-consultas/restaurado.sqlite

# Migrar SQLite para PostgreSQL, com o portal parado
npm run migrar-banco -- /var/lib/portal-consultas/portal.sqlite "$PORTAL_DATABASE_URL"
```

O backup é criptografado com `PORTAL_ENCRYPTION_KEY`. A restauração e a migração exigem um destino novo ou vazio e encerram as sessões restauradas. Para evitar expor a senha do PostgreSQL na linha de comando, omita o destino da migração: o comando usa `PORTAL_DATABASE_URL`.

Para executar diretamente no PostgreSQL, instale as dependências com `npm ci` (incluindo a dependência opcional `pg`) e defina `PORTAL_DATABASE_URL=postgresql://...`. O esquema é criado automaticamente. Sem essa variável, o portal usa SQLite.

### Instalação

- Docker: `docker compose -f deploy/compose.yaml up -d --build`. O contêiner deve ficar atrás de um proxy HTTPS.
- Servidor Linux: copie [`deploy/portal-consultas.service`](deploy/portal-consultas.service) para o systemd, crie o usuário `portal-consultas` e os diretórios indicados no arquivo.
- HTTPS: ajuste [`deploy/nginx.conf`](deploy/nginx.conf) para o domínio e os certificados utilizados.

### Variáveis de ambiente adicionais

| Variável | Padrão | Uso |
| --- | --- | --- |
| `PORTAL_ENV` | — | `production` ativa as verificações de produção; `NODE_ENV=production` tem o mesmo efeito |
| `PORTAL_DATABASE_URL` | — | Conexão PostgreSQL |
| `PORTAL_ERP_URL` | — | Endereço do ERP; habilita o envio de cobranças |
| `PORTAL_TO_ERP_SECRET` | `PORTAL_ERP_SECRET` | Segredo dos eventos enviados ao ERP |
| `PORTAL_ERP_ACESYS_ID` | primeiro valor recebido | UUID da Acesys no ERP AHR; fixa o pagador aceito pelo portal |
| `PORTAL_ACESYS_OPERADORES` | vazio | E-mails da equipe Acesys com acesso à administração global |
| `PORTAL_ACESYS_INSTRUCOES_PAGAMENTO` | — | Instruções exibidas aos clientes para pagar à Acesys |
| `PORTAL_ERP_TIMEOUT_MS` | `10000` | Tempo máximo de envio ao ERP |
| `PORTAL_ENCRYPTION_KEY` | — | 32 bytes em hexadecimal ou base64 |
| `PORTAL_ENCRYPTION_KEYS_PREVIOUS` | — | Chaves anteriores para rotação |
| `PORTAL_PROVIDERS` | vazio | Fornecedores reais habilitados |
| `PORTAL_PROVIDER_MODE` | — | `real` ou `simulado` |
| `PORTAL_PROVIDERS_CONFIG` | — | Arquivo JSON de mapeamento e ordem dos fornecedores |
| `PORTAL_PROVIDER_COSTS` | custos de referência | Custos em centavos por fornecedor e produto |
| `PORTAL_PROVIDER_TIMEOUT_MS` | 10000; 30000 para crédito | Tempo máximo de cada chamada |
| `PORTAL_PROVIDER_CONCURRENCY` | `5` | Chamadas simultâneas por fornecedor |
| `PORTAL_CACHE_DISABLED` | — | Produtos sem cache, separados por vírgula, ou `todos` |
| `PORTAL_GETBYTE_PROTESTOS_NACIONAIS` | `false` | Use `true` somente se o contrato garantir cobertura nacional dos protestos incluídos no Serasa |

## Testes

```bash
npm test
```

Os testes usam fornecedores simulados ou respostas locais. Para executar também os testes com um servidor Firebird local, defina `PORTAL_TEST_FIREBIRD=1`. O teste de leitura usa as tabelas descritas em `test/firebird.test.mjs`. O teste de gravação, em `test/acesys-storage.test.mjs`, cria e remove um banco temporário em `/tmp/fbtest`, executa o script SQL com `isql-fb` e usa os usuários locais `PORTAL_RO` e `PORTAL_RW`. Execute-o somente em um servidor de testes.

Para testar o PostgreSQL, defina `PORTAL_TEST_POSTGRES_URL` com uma conexão de teste que tenha permissão para criar bancos. O teste cria e remove bancos temporários.

## Pendências para produção

- Mapear e validar o esquema real de uma instalação do Acesys e configurar os túneis dedicados.
- Contratar os fornecedores, homologar as respostas com as credenciais reais e confirmar a autorização para exibição e armazenamento dos dados.
- Homologar a integração de cobrança com o ERP AHR e definir a política de retenção dos backups externos.
