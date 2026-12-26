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

Em **Saldo e faturamento**, a demonstração permite simular o recebimento de alterações de preço, suspensão e pagamentos do ERP AHR.

Os dados ficam em `data/demo.sqlite`. Para recomeçar, pare o servidor e remova os arquivos `data/demo.sqlite*`.

## Conectar ao Firebird

Copie `config/portal.example.json` para `config/portal.json` e ajuste os nomes das tabelas e colunas. **Os nomes do exemplo são ilustrativos**, pois o esquema real do Acesys ainda não foi levantado.

Cada empresa tem sua própria conexão e seu próprio vínculo com `clients.id` do ERP AHR. A conexão deve usar um usuário Firebird dedicado, com permissão somente `SELECT`. O portal recusa `SYSDBA`, executa apenas `SELECT` com parâmetros e usa transações somente leitura, encerradas com rollback.

O mapeamento exige:

- `identidade`: tabela com uma única linha que identifica a instalação. Se o valor for diferente do esperado, nenhuma informação é retornada. Quando o Acesys não tiver essa informação, crie uma view dedicada ou outra estrutura aprovada pelo responsável pelo banco.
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

O portal identifica a empresa pelo `erp_cliente_id` previamente vinculado. Eventos repetidos não são aplicados novamente. Somente versões mais recentes são aceitas, e versões com vigência futura entram em vigor na data informada. Se uma condição mudar antes da confirmação de um orçamento, o usuário precisa gerar outro orçamento.

A lista `produtos` contém apenas as consultas liberadas. Cada produto aceita `preco_centavos` e, opcionalmente, `limite_mensal_centavos`. `limite_mensal_centavos: null` na configuração significa ausência de limite mensal.

Campos de `faturamento`:

- `modalidade`: `pre_pago` ou `pos_pago`.
- `meio`: `pix` ou `boleto`.
- `limite_credito_centavos`: obrigatório no pós-pago.
- Opcionais: `dia_fechamento`, `dia_vencimento`, `contato_cobranca`, `emissao` (`automatica` ou `aprovacao`), `centro_custo` e `nfse` (`manual`, `pagamento` ou `consumo`; padrão `manual`).

O mesmo endpoint recebe pagamentos confirmados pelo ERP:

```json
{
  "evento_id": "evt_erp_002",
  "tipo": "pagamento.confirmado",
  "erp_cliente_id": "0b8e6c1a-3f4d-4a2b-8c7d-9e0f1a2b3c4d",
  "pagamento_id": "pag_001",
  "valor_pago_centavos": 20000,
  "modalidade": "pre_pago"
}
```

No pré-pago, o pagamento credita o saldo. No pós-pago, reduz o consumo em aberto. Cada `pagamento_id` é registrado uma única vez por empresa.

## Faturamento

A integração de cobrança é habilitada ao definir `PORTAL_ERP_URL`. O portal grava cada evento em uma fila persistente e envia para `${PORTAL_ERP_URL}/api/integracoes/portal/eventos`. A assinatura usa `PORTAL_TO_ERP_SECRET`, se definido, ou `PORTAL_ERP_SECRET`. Falhas de entrega são repetidas automaticamente, com intervalo crescente de 5 segundos até 1 hora. Uma resposta 409 interrompe o envio daquele evento até que um administrador solicite o reenvio. O mesmo evento mantém seu identificador e conteúdo em todas as tentativas.

Na demonstração sem `PORTAL_ERP_URL`, o portal gera Pix, boletos e notas fiscais fictícios.

Campos opcionais de `cliente.configuracao_alterada`:

```json
{
  "permitir_nao_cadastrados": false,
  "mensalidade_centavos": 0,
  "franquias": { "receita_cnpj": 10 },
  "limite_diario_centavos": null,
  "alerta_saldo_centavos": 2000
}
```

- `franquias`: quantidade gratuita por produto em cada mês civil, no horário de Brasília. Consultas em cache e consultas que falham não consomem a franquia.
- `limite_diario_centavos`: limite de gastos por dia. `alerta_saldo_centavos`: exibe um aviso quando o saldo pré-pago fica igual ou abaixo desse valor.
- `permitir_nao_cadastrados`: permite consultar um CNPJ ou CPF que não esteja no Acesys, informando UF ou data de nascimento quando necessário. O portal não grava esses documentos no Firebird.
- Produtos de crédito adicionais: `spc`, `boa_vista` e `quod`. O portal nunca substitui um birô por outro.

As configurações e os pagamentos da versão anterior continuam sendo aceitos. Cada nova configuração substitui a anterior; campos opcionais ausentes assumem seus valores padrão.

Em **Saldo e faturamento**, administradores e usuários `completo` podem solicitar recargas pré-pagas de pelo menos R$ 5,00 e visualizar Pix copia e cola, linha digitável do boleto, PDF e NFS-e. O saldo só aumenta após a confirmação do pagamento pelo ERP.

O fechamento ocorre automaticamente após o fim de cada ciclo, conforme `dia_fechamento` (padrão: último dia do mês). Também é possível fechar manualmente um período já encerrado. O pós-pago cobra o consumo mais a mensalidade. O pré-pago cobra no fechamento somente a mensalidade, e o pagamento dessa mensalidade não adiciona saldo. Fechamentos com valor zero não são enviados ao ERP.

Eventos financeiros recebidos em `POST /api/v1/interno/erp/eventos`:

| Evento | Campos adicionais aos identificadores comuns |
| --- | --- |
| `cobranca.emitida` | `referencia`, `erp_titulo_id`, `meio`, `vencimento`, `pix_emv`, `linha_digitavel`, `pdf_url` |
| `pagamento.confirmado` | Campos existentes e `referencia` opcional; quando informada, o portal confere valor e modalidade |
| `cobranca.cancelada` | `referencia`, `motivo`; cancelar um fechamento pós-pago mantém a dívida |
| `pagamento.estornado` | `estorno_id`, `pagamento_id`, `referencia`, `valor_centavos`, `motivo`; estorno integral |
| `divida.regularizada` | `regularizacao_id`, `valor_centavos`, `motivo` |
| `consulta.estornada` | `consulta_id`, `motivo`; devolve o valor uma única vez |
| `nfse.emitida` | `referencia`, `numero`, `valor_centavos` |
| `nfse.cancelada` | `referencia`, `numero` |
| `conciliacao.consultar` | `mes` (`AAAA-MM`); leitura que retorna carteira, cobranças, resumo e consultas sem dados pessoais |

Os campos comuns são `evento_id`, `tipo` e `erp_cliente_id`. Os valores monetários são centavos inteiros.

Se um pagamento pré-pago for estornado depois que parte do saldo foi consumida, a diferença vira dívida de estorno e bloqueia novas consultas pagas até `divida.regularizada`. O estorno de uma consulta pós-paga ainda não fechada a exclui do fechamento. Se ela já estiver em um fechamento não pago, o crédito é descontado no fechamento seguinte. Se já estiver paga, o valor vai para o saldo pré-pago.

O portal envia `recarga.solicitada`, `fechamento.criado` e `consumo.resumo`. O resumo do mês anterior é enviado automaticamente e pode ser reenviado pela tela. Ele inclui os custos dos fornecedores e `consumido_pre_pago_centavos`, o consumo pré-pago líquido do mês usado pelo ERP para emitir a NFS-e. A emissão de Pix, boletos e NFS-e é feita pelo ERP AHR.

## Usuários e autenticação em duas etapas

| Perfil | Permissões |
| --- | --- |
| `administrador` | Todas as consultas, faturamento, convites, gerenciamento de usuários e auditoria da própria empresa |
| `completo` | Consultas cadastrais e de crédito, recargas e faturamento |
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

Cada tentativa registra fornecedor, situação, duração e custo. Os custos padrão são valores de referência; informe os valores contratados em `PORTAL_PROVIDER_COSTS`, por exemplo:

```bash
export PORTAL_PROVIDER_COSTS='{"getbyte":{"serasa":790,"boa_vista":490}}'
```

Um fornecedor sem custo conhecido não é utilizado. Esse é o caso inicial da Boa Vista pela getByte.

O portal tenta no máximo dois fornecedores para o mesmo produto. A alternativa só é usada quando há comprovação de que a primeira chamada não foi processada: falha ao estabelecer a conexão ou resposta HTTP 401, 402, 403 ou 429. Por padrão, a alternativa não pode custar mais que o primeiro fornecedor; `limite_custo_centavos` permite definir outro limite. Depois de três falhas consecutivas, o fornecedor fica suspenso por um minuto.

Tempo esgotado, erro 5xx ou resposta inválida deixam o bloco **em verificação**. O cliente não é cobrado por esse bloco, e o portal não repete a chamada automaticamente. O custo estimado do fornecedor permanece registrado para conferência.

- Demonstração (`--demo`): sempre simulada.
- Produção (`PORTAL_ENV=production` ou `NODE_ENV=production`): somente fornecedores reais. Se estiverem desativados, a consulta fica indisponível.
- Piloto fora de produção: mantém a simulação anterior enquanto nenhum fornecedor real estiver configurado. Use `PORTAL_PROVIDER_MODE=real` para desativar essa simulação.

Para usar outro fornecedor, copie [`config/fornecedores.example.json`](config/fornecedores.example.json), preencha conforme a documentação contratada, defina `PORTAL_PROVIDERS_CONFIG` e inclua o identificador em `PORTAL_PROVIDERS`. O exemplo é ilustrativo. Somente URLs HTTPS são aceitas.

- Cada consulta define `url`, `metodo` (`GET` ou `POST`), `parametros`, `corpo`, `cabecalhos_env`, `atualidade` e `resposta`. Para requisições diferentes por documento, use `cpf` e `cnpj` dentro do produto.
- Variáveis disponíveis: `${documento}`, `${tipo_documento}`, `${uf}`, `${data_nascimento}` e `${inscricao_estadual}`.
- `resposta.campos` relaciona os campos exibidos aos caminhos da resposta. Campos reconhecidos pela tela: `situacao`, `nome`, `data_situacao`, `uf`, `inscricao_estadual`, `score`, `quantidade_pendencias`, `valor_total_centavos`, `possui_restricao`, `possui_protestos`, `quantidade`, `titulos`.
- Informe em `falhas_antes_processamento` somente códigos que o fornecedor garanta ocorrerem antes de processar ou cobrar.
- `ordem` define os fornecedores por produto. `ufs` e `empresas` permitem alterar essa ordem por UF ou empresa. Opcionalmente, `ufs` dentro de uma consulta limita os estados atendidos.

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

Com `PORTAL_ENCRYPTION_KEY`, consultas, orçamentos, cache, cobranças, convites, documentos avulsos e segredos são armazenados com AES-256-GCM. Ao iniciar com a chave, o portal criptografa os dados antigos. Para trocar a chave, coloque a nova em `PORTAL_ENCRYPTION_KEY` e a anterior em `PORTAL_ENCRYPTION_KEYS_PREVIOUS` (separadas por vírgula), inicie o portal e depois remova a chave anterior. A demonstração cria automaticamente um arquivo `<banco>.demo-key`.

Credenciais de fornecedores e do Firebird também podem ser gravadas criptografadas no banco. Variáveis de ambiente têm prioridade sobre esses valores.

```bash
node src/server.mjs gravar-segredo PORTAL_GETBYTE_API_KEY   # informe o valor pela entrada padrão
node src/server.mjs remover-segredo PORTAL_GETBYTE_API_KEY
node src/server.mjs retencao
```

Pare o servidor SQLite antes de executar comandos de manutenção. No PostgreSQL, os comandos de manutenção podem ser executados com o servidor ativo.

Após 90 dias, o portal exclui os dados pessoais das consultas e mantém somente os valores necessários ao faturamento. A auditoria é mantida por 12 meses. A retenção é executada na inicialização e depois a cada hora.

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

Os testes usam fornecedores simulados ou respostas locais. Os testes do Firebird usam um driver simulado. Para executar também o teste com um servidor Firebird local preparado com as tabelas descritas em `test/firebird.test.mjs`, defina `PORTAL_TEST_FIREBIRD=1`.

Para testar o PostgreSQL, defina `PORTAL_TEST_POSTGRES_URL` com uma conexão de teste que tenha permissão para criar bancos. O teste cria e remove bancos temporários.

## Pendências para produção

- Mapear e validar o esquema real de uma instalação do Acesys e configurar os túneis dedicados.
- Contratar os fornecedores, homologar as respostas com as credenciais reais e confirmar a autorização para exibição e armazenamento dos dados.
- Homologar a integração de cobrança com o ERP AHR e definir a política de retenção dos backups externos.
