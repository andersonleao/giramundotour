/**
 * GiraMundoTour - Serviço de Busca de Passagens Aéreas
 *
 * Integração com Flights Sky API (RapidAPI) para busca de voos reais
 * via dados do Skyscanner, com fallback para dados simulados.
 */

const https = require('https');
const serpApiService = require('./serpapi.service');
const travelpayoutsService = require('./travelpayouts.service');
const airlabsService = require('./airlabs.service');
const aviationstackService = require('./aviationstack.service');
const smilesService = require('./smiles.service');
const iberiaService = require('./iberia.service');

class FlightSearchService {
    constructor() {
        // Configuração Flights Sky API (RapidAPI)
        this.rapidApi = {
            key: process.env.RAPIDAPI_KEY || '',
            host: process.env.RAPIDAPI_HOST || 'flights-sky.p.rapidapi.com'
        };

        // Circuit breaker: desabilita serviços que retornaram 429 (quota esgotada)
        // Reativados ao reiniciar o processo (deploy).
        this._quotaExcedida = { flightsSky: false, aviationStack: false };

        // Tabelas de conversão de pontos (valores aproximados por milha/ponto)
        this.pontosConfig = {
            'LA': { nome: 'LATAM Pass', valorPonto: 0.025, minPontos: 5000, taxaEmbarque: true },
            'G3': { nome: 'Smiles', valorPonto: 0.022, minPontos: 5000, taxaEmbarque: true },
            'AD': { nome: 'Azul Fidelidade', valorPonto: 0.020, minPontos: 4000, taxaEmbarque: true }
        };

        // Aeroportos brasileiros principais
        this.aeroportosBR = {
            'GRU': { cidade: 'São Paulo', nome: 'Guarulhos', uf: 'SP' },
            'CGH': { cidade: 'São Paulo', nome: 'Congonhas', uf: 'SP' },
            'GIG': { cidade: 'Rio de Janeiro', nome: 'Galeão', uf: 'RJ' },
            'SDU': { cidade: 'Rio de Janeiro', nome: 'Santos Dumont', uf: 'RJ' },
            'BSB': { cidade: 'Brasília', nome: 'Presidente JK', uf: 'DF' },
            'CNF': { cidade: 'Belo Horizonte', nome: 'Confins', uf: 'MG' },
            'SSA': { cidade: 'Salvador', nome: 'Dep. Luís E. Magalhães', uf: 'BA' },
            'REC': { cidade: 'Recife', nome: 'Guararapes', uf: 'PE' },
            'FOR': { cidade: 'Fortaleza', nome: 'Pinto Martins', uf: 'CE' },
            'POA': { cidade: 'Porto Alegre', nome: 'Salgado Filho', uf: 'RS' },
            'CWB': { cidade: 'Curitiba', nome: 'Afonso Pena', uf: 'PR' },
            'VCP': { cidade: 'Campinas', nome: 'Viracopos', uf: 'SP' },
            'FLN': { cidade: 'Florianópolis', nome: 'Hercílio Luz', uf: 'SC' },
            'NVT': { cidade: 'Navegantes', nome: 'Ministro Victor Konder', uf: 'SC' },
            'IMP': { cidade: 'Imperatriz', nome: 'Prefeito Renato Moreira', uf: 'MA' },
            'MAO': { cidade: 'Manaus', nome: 'Eduardo Gomes', uf: 'AM' },
            'BEL': { cidade: 'Belém', nome: 'Val de Cans', uf: 'PA' },
            'NAT': { cidade: 'Natal', nome: 'Gov. Aluízio Alves', uf: 'RN' },
            'MCZ': { cidade: 'Maceió', nome: 'Zumbi dos Palmares', uf: 'AL' },
            'VIX': { cidade: 'Vitória', nome: 'Eurico Salles', uf: 'ES' },
            'CGB': { cidade: 'Cuiabá', nome: 'Marechal Rondon', uf: 'MT' },
            'GYN': { cidade: 'Goiânia', nome: 'Santa Genoveva', uf: 'GO' },
            'OPS': { cidade: 'Sinop', nome: 'Pres. João Batista Figueiredo', uf: 'MT' },
            'IGU': { cidade: 'Foz do Iguaçu', nome: 'Cataratas', uf: 'PR' },
            'UDI': { cidade: 'Uberlândia', nome: 'Ten. Cel. Av. César Bombonato', uf: 'MG' }
        };

        // Aeroportos onde a LATAM (LA) opera regularmente mas os provedores
        // externos frequentemente não retornam a companhia. Nessas rotas a busca
        // injeta voos LATAM ao final (mergeVoos deduplica se já vierem da API).
        this.aeroportosLatamGarantida = new Set(['MDZ', 'IGU']);

        // Catálogo de voos reais observados (LATAM, GOL, Azul e parceiros) por rota.
        // Serve como fallback garantido quando as APIs falham ou estão sem cota.
        // partida/chegada em HH:MM, diasChegada=quantos dias depois (0=mesmo dia, 1=dia seguinte).
        // escalas: número de conexões. segmentos: opcional, detalha cada trecho.
        this.voosReais = {
            // ── REC ↔ LAS (Las Vegas) ─────────────────────────────────────────
            'REC-LAS': [
                {
                    cia: 'LA', numero: 'LA8082',
                    partida: '16:15', chegada: '14:01', diasChegada: 1, escalas: 2,
                    segmentos: [
                        { companhia: 'LA', numeroVoo: 'LA3082', origem: 'REC', destino: 'GRU', partida: '', chegada: '', duracao: 230 },
                        { companhia: 'LA', numeroVoo: 'LA8082', origem: 'GRU', destino: 'LAX', partida: '', chegada: '', duracao: 720 },
                        { companhia: 'LA', numeroVoo: 'LA1822', origem: 'LAX', destino: 'LAS', partida: '', chegada: '', duracao: 80 },
                    ]
                }
            ],
            'LAS-REC': [
                { cia: 'LA', numero: 'LA8083', partida: '23:15', chegada: '20:50', diasChegada: 1, escalas: 2 }
            ],

            // ── REC ↔ POA (Porto Alegre) via GRU ─────────────────────────────
            'REC-POA': [
                {
                    cia: 'LA', numero: 'LA3082',
                    partida: '13:30', chegada: '23:40', diasChegada: 0, escalas: 1,
                    segmentos: [
                        { companhia: 'LA', numeroVoo: 'LA3082', origem: 'REC', destino: 'GRU', partida: '', chegada: '', duracao: 195 },
                        { companhia: 'LA', numeroVoo: 'LA3461', origem: 'GRU', destino: 'POA', partida: '', chegada: '', duracao: 115 },
                    ]
                }
            ],
            'POA-REC': [
                {
                    cia: 'LA', numero: 'LA3462',
                    partida: '04:45', chegada: '15:30', diasChegada: 0, escalas: 1,
                    segmentos: [
                        { companhia: 'LA', numeroVoo: 'LA3462', origem: 'POA', destino: 'GRU', partida: '', chegada: '', duracao: 115 },
                        { companhia: 'LA', numeroVoo: 'LA3083', origem: 'GRU', destino: 'REC', partida: '', chegada: '', duracao: 195 },
                    ]
                },
                {
                    cia: 'LA', numero: 'LA3464',
                    partida: '15:00', chegada: '23:45', diasChegada: 0, escalas: 1,
                    segmentos: [
                        { companhia: 'LA', numeroVoo: 'LA3464', origem: 'POA', destino: 'GRU', partida: '', chegada: '', duracao: 115 },
                        { companhia: 'LA', numeroVoo: 'LA3085', origem: 'GRU', destino: 'REC', partida: '', chegada: '', duracao: 195 },
                    ]
                }
            ],

            // ── REC ↔ BEL (Belém) — diretos Azul + conexões via GRU ─────────
            'REC-BEL': [
                // Azul direto — 22:40 → 01:20 próximo dia (2h40min)
                { cia: 'AD', numero: 'AD4949', partida: '22:40', chegada: '01:20', diasChegada: 1, escalas: 0 },
                // Azul direto — 09:30 → 12:10 (2h40min)
                { cia: 'AD', numero: 'AD4432', partida: '09:30', chegada: '12:10', diasChegada: 0, escalas: 0 },
                {
                    cia: 'LA', numero: 'LA3009',
                    partida: '06:40', chegada: '17:05', diasChegada: 0, escalas: 1,
                    segmentos: [
                        { companhia: 'LA', numeroVoo: 'LA3009', origem: 'REC', destino: 'GRU', partida: '06:40', chegada: '09:15', duracao: 155 },
                        { companhia: 'LA', numeroVoo: 'LA3315', origem: 'GRU', destino: 'BEL', partida: '11:00', chegada: '14:05', duracao: 185 },
                    ]
                },
                {
                    cia: 'LA', numero: 'LA3013',
                    partida: '11:15', chegada: '21:40', diasChegada: 0, escalas: 1,
                    segmentos: [
                        { companhia: 'LA', numeroVoo: 'LA3013', origem: 'REC', destino: 'GRU', partida: '11:15', chegada: '14:00', duracao: 165 },
                        { companhia: 'LA', numeroVoo: 'LA3319', origem: 'GRU', destino: 'BEL', partida: '18:00', chegada: '21:40', duracao: 220 },
                    ]
                },
                {
                    cia: 'G3', numero: 'G31703',
                    partida: '05:55', chegada: '14:20', diasChegada: 0, escalas: 1,
                    segmentos: [
                        { companhia: 'G3', numeroVoo: 'G31703', origem: 'REC', destino: 'GRU', partida: '05:55', chegada: '08:30', duracao: 155 },
                        { companhia: 'G3', numeroVoo: 'G31163', origem: 'GRU', destino: 'BEL', partida: '10:20', chegada: '14:20', duracao: 240 },
                    ]
                },
                {
                    cia: 'AD', numero: 'AD2823',
                    partida: '13:00', chegada: '23:20', diasChegada: 0, escalas: 1,
                    segmentos: [
                        { companhia: 'AD', numeroVoo: 'AD2823', origem: 'REC', destino: 'VCP', partida: '13:00', chegada: '15:45', duracao: 165 },
                        { companhia: 'AD', numeroVoo: 'AD4283', origem: 'VCP', destino: 'BEL', partida: '19:30', chegada: '23:20', duracao: 230 },
                    ]
                },
            ],
            'BEL-REC': [
                // Azul direto — 06:20 → 08:50 (2h30min)
                { cia: 'AD', numero: 'AD4987', partida: '06:20', chegada: '08:50', diasChegada: 0, escalas: 0 },
                // Azul direto — 17:55 → 20:25 (2h30min)
                { cia: 'AD', numero: 'AD4433', partida: '17:55', chegada: '20:25', diasChegada: 0, escalas: 0 },
                {
                    cia: 'LA', numero: 'LA3316',
                    partida: '07:00', chegada: '17:30', diasChegada: 0, escalas: 1,
                    segmentos: [
                        { companhia: 'LA', numeroVoo: 'LA3316', origem: 'BEL', destino: 'GRU', partida: '07:00', chegada: '10:45', duracao: 225 },
                        { companhia: 'LA', numeroVoo: 'LA3010', origem: 'GRU', destino: 'REC', partida: '14:00', chegada: '17:30', duracao: 210 },
                    ]
                },
                {
                    cia: 'LA', numero: 'LA3320',
                    partida: '14:20', chegada: '23:10', diasChegada: 0, escalas: 1,
                    segmentos: [
                        { companhia: 'LA', numeroVoo: 'LA3320', origem: 'BEL', destino: 'GRU', partida: '14:20', chegada: '18:00', duracao: 220 },
                        { companhia: 'LA', numeroVoo: 'LA3014', origem: 'GRU', destino: 'REC', partida: '20:00', chegada: '23:10', duracao: 190 },
                    ]
                },
                {
                    cia: 'G3', numero: 'G31164',
                    partida: '08:30', chegada: '17:55', diasChegada: 0, escalas: 1,
                    segmentos: [
                        { companhia: 'G3', numeroVoo: 'G31164', origem: 'BEL', destino: 'GRU', partida: '08:30', chegada: '12:25', duracao: 235 },
                        { companhia: 'G3', numeroVoo: 'G31704', origem: 'GRU', destino: 'REC', partida: '14:30', chegada: '17:55', duracao: 205 },
                    ]
                },
                {
                    cia: 'AD', numero: 'AD4284',
                    partida: '07:10', chegada: '17:45', diasChegada: 0, escalas: 1,
                    segmentos: [
                        { companhia: 'AD', numeroVoo: 'AD4284', origem: 'BEL', destino: 'VCP', partida: '07:10', chegada: '11:30', duracao: 260 },
                        { companhia: 'AD', numeroVoo: 'AD2824', origem: 'VCP', destino: 'REC', partida: '14:10', chegada: '17:45', duracao: 215 },
                    ]
                },
            ],

            // ── REC ↔ MAO (Manaus) via BSB ou GRU ───────────────────────────
            'REC-MAO': [
                {
                    cia: 'LA', numero: 'LA3078',
                    partida: '07:30', chegada: '18:40', diasChegada: 0, escalas: 1,
                    segmentos: [
                        { companhia: 'LA', numeroVoo: 'LA3078', origem: 'REC', destino: 'BSB', partida: '07:30', chegada: '10:00', duracao: 150 },
                        { companhia: 'LA', numeroVoo: 'LA3209', origem: 'BSB', destino: 'MAO', partida: '14:00', chegada: '18:40', duracao: 280 },
                    ]
                },
                {
                    cia: 'G3', numero: 'G31771',
                    partida: '06:00', chegada: '18:05', diasChegada: 0, escalas: 1,
                    segmentos: [
                        { companhia: 'G3', numeroVoo: 'G31771', origem: 'REC', destino: 'GRU', partida: '06:00', chegada: '08:40', duracao: 160 },
                        { companhia: 'G3', numeroVoo: 'G31083', origem: 'GRU', destino: 'MAO', partida: '13:00', chegada: '18:05', duracao: 305 },
                    ]
                },
            ],
            'MAO-REC': [
                {
                    cia: 'LA', numero: 'LA3210',
                    partida: '06:00', chegada: '18:05', diasChegada: 0, escalas: 1,
                    segmentos: [
                        { companhia: 'LA', numeroVoo: 'LA3210', origem: 'MAO', destino: 'BSB', partida: '06:00', chegada: '10:40', duracao: 280 },
                        { companhia: 'LA', numeroVoo: 'LA3079', origem: 'BSB', destino: 'REC', partida: '14:30', chegada: '18:05', duracao: 215 },
                    ]
                },
            ],

            // ── FOR ↔ BEL (Fortaleza - Belém) ───────────────────────────────
            'FOR-BEL': [
                {
                    cia: 'LA', numero: 'LA3335',
                    partida: '08:00', chegada: '17:30', diasChegada: 0, escalas: 1,
                    segmentos: [
                        { companhia: 'LA', numeroVoo: 'LA3335', origem: 'FOR', destino: 'GRU', partida: '08:00', chegada: '11:30', duracao: 210 },
                        { companhia: 'LA', numeroVoo: 'LA3315', origem: 'GRU', destino: 'BEL', partida: '14:00', chegada: '17:30', duracao: 210 },
                    ]
                },
                {
                    cia: 'G3', numero: 'G31241',
                    partida: '06:30', chegada: '14:50', diasChegada: 0, escalas: 1,
                    segmentos: [
                        { companhia: 'G3', numeroVoo: 'G31241', origem: 'FOR', destino: 'GRU', partida: '06:30', chegada: '09:40', duracao: 190 },
                        { companhia: 'G3', numeroVoo: 'G31163', origem: 'GRU', destino: 'BEL', partida: '11:30', chegada: '14:50', duracao: 200 },
                    ]
                },
            ],
            'BEL-FOR': [
                {
                    cia: 'LA', numero: 'LA3316',
                    partida: '06:30', chegada: '16:00', diasChegada: 0, escalas: 1,
                    segmentos: [
                        { companhia: 'LA', numeroVoo: 'LA3316', origem: 'BEL', destino: 'GRU', partida: '06:30', chegada: '10:15', duracao: 225 },
                        { companhia: 'LA', numeroVoo: 'LA3336', origem: 'GRU', destino: 'FOR', partida: '13:00', chegada: '16:00', duracao: 180 },
                    ]
                },
            ],

            // ── SSA ↔ BEL (Salvador - Belém) ─────────────────────────────────
            'SSA-BEL': [
                {
                    cia: 'LA', numero: 'LA3095',
                    partida: '07:00', chegada: '16:30', diasChegada: 0, escalas: 1,
                    segmentos: [
                        { companhia: 'LA', numeroVoo: 'LA3095', origem: 'SSA', destino: 'GRU', partida: '07:00', chegada: '09:30', duracao: 150 },
                        { companhia: 'LA', numeroVoo: 'LA3315', origem: 'GRU', destino: 'BEL', partida: '13:00', chegada: '16:30', duracao: 210 },
                    ]
                },
            ],
            'BEL-SSA': [
                {
                    cia: 'LA', numero: 'LA3316',
                    partida: '08:30', chegada: '16:10', diasChegada: 0, escalas: 1,
                    segmentos: [
                        { companhia: 'LA', numeroVoo: 'LA3316', origem: 'BEL', destino: 'GRU', partida: '08:30', chegada: '12:15', duracao: 225 },
                        { companhia: 'LA', numeroVoo: 'LA3096', origem: 'GRU', destino: 'SSA', partida: '14:00', chegada: '16:10', duracao: 130 },
                    ]
                },
            ],

            // ── GRU ↔ BEL (São Paulo Guarulhos - Belém) ─────────────────────
            'GRU-BEL': [
                { cia: 'LA', numero: 'LA3315', partida: '11:00', chegada: '14:05', diasChegada: 0, escalas: 0 },
                { cia: 'LA', numero: 'LA3317', partida: '18:00', chegada: '21:30', diasChegada: 0, escalas: 0 },
                { cia: 'G3', numero: 'G31163', partida: '10:15', chegada: '14:00', diasChegada: 0, escalas: 0 },
                { cia: 'AD', numero: 'AD4283', partida: '08:30', chegada: '12:10', diasChegada: 0, escalas: 0 },
            ],
            'BEL-GRU': [
                { cia: 'LA', numero: 'LA3316', partida: '07:00', chegada: '10:45', diasChegada: 0, escalas: 0 },
                { cia: 'LA', numero: 'LA3318', partida: '14:20', chegada: '18:05', diasChegada: 0, escalas: 0 },
                { cia: 'G3', numero: 'G31164', partida: '08:30', chegada: '12:25', diasChegada: 0, escalas: 0 },
                { cia: 'AD', numero: 'AD4284', partida: '13:00', chegada: '17:00', diasChegada: 0, escalas: 0 },
            ],

            // ── GRU ↔ MAO (São Paulo - Manaus) ──────────────────────────────
            'GRU-MAO': [
                { cia: 'LA', numero: 'LA3207', partida: '06:00', chegada: '10:50', diasChegada: 0, escalas: 0 },
                { cia: 'LA', numero: 'LA3205', partida: '22:00', chegada: '02:50', diasChegada: 1, escalas: 0 },
                { cia: 'G3', numero: 'G31083', partida: '13:00', chegada: '18:05', diasChegada: 0, escalas: 0 },
                { cia: 'AD', numero: 'AD4541', partida: '23:00', chegada: '03:40', diasChegada: 1, escalas: 0 },
            ],
            'MAO-GRU': [
                { cia: 'LA', numero: 'LA3208', partida: '06:15', chegada: '11:00', diasChegada: 0, escalas: 0 },
                { cia: 'LA', numero: 'LA3206', partida: '23:50', chegada: '04:40', diasChegada: 1, escalas: 0 },
                { cia: 'G3', numero: 'G31084', partida: '07:15', chegada: '12:25', diasChegada: 0, escalas: 0 },
                { cia: 'AD', numero: 'AD4542', partida: '05:00', chegada: '09:40', diasChegada: 0, escalas: 0 },
            ]
        };
    }

    // ============================================================
    //  FLIGHTS SKY API - Requisição genérica
    // ============================================================

    async requestFlightsSky(path) {
        if (this._quotaExcedida.flightsSky) return null;
        return new Promise((resolve) => {
            const options = {
                hostname: this.rapidApi.host,
                port: 443,
                path,
                method: 'GET',
                headers: {
                    'X-RapidAPI-Key': this.rapidApi.key,
                    'X-RapidAPI-Host': this.rapidApi.host,
                    'Accept': 'application/json'
                }
            };

            const req = https.request(options, (res) => {
                let data = '';
                res.on('data', chunk => data += chunk);
                res.on('end', () => {
                    try {
                        const json = JSON.parse(data);
                        if (res.statusCode === 429) {
                            console.warn('⛔ Flights Sky: quota mensal esgotada — desabilitado até próximo deploy');
                            this._quotaExcedida.flightsSky = true;
                            resolve(null);
                            return;
                        }
                        if (res.statusCode !== 200) {
                            console.error(`❌ Flights Sky API [${res.statusCode}]:`, json.message || '');
                            resolve(null);
                            return;
                        }
                        resolve(json);
                    } catch (e) {
                        console.error('❌ Erro ao parsear resposta Flights Sky:', e.message);
                        resolve(null);
                    }
                });
            });

            req.setTimeout(8000, () => { req.destroy(); resolve(null); });
            req.on('error', (err) => {
                console.error('❌ Erro de conexão Flights Sky:', err.message);
                resolve(null);
            });

            req.end();
        });
    }

    // ============================================================
    //  BUSCA DE VOOS
    // ============================================================

    mapClasseSky(classe) {
        const mapa = { 'economica': 'economy', 'executiva': 'business', 'primeira': 'first' };
        return mapa[classe] || 'economy';
    }

    /**
     * Busca voos na Flights Sky API usando search-one-way.
     * Sempre usa one-way para obter todas as opções disponíveis independentemente.
     * Para ida e volta, chamar duas vezes com parâmetros invertidos.
     */
    async buscarFlightsSky(params) {
        if (!this.rapidApi.key) {
            console.log('⚠️ RAPIDAPI_KEY não configurada — usando dados simulados');
            return null;
        }

        const qp = new URLSearchParams({
            fromEntityId: params.origem,
            toEntityId: params.destino,
            departDate: params.dataIda,
            adults: params.adultos || 1,
            currency: 'BRL',
            market: 'BR',
            countryCode: 'BR',
            cabinClass: this.mapClasseSky(params.classe)
        });

        if (params.criancas > 0) qp.append('children', params.criancas);
        if (params.bebes > 0) qp.append('infants', params.bebes);

        const path = `/flights/search-one-way?${qp.toString()}`;
        console.log(`🔍 Flights Sky [search-one-way]:`, path);

        // Primeira chamada
        let response = await this.requestFlightsSky(path);

        // Polling: se status=incomplete, aguardar e buscar novamente.
        // Reduzido para 2×1500ms para caber na janela paralela <60s (nginx).
        const maxRetries = 2;
        const delayMs = 1500;
        if (response && response.data && response.data.context && response.data.context.status === 'incomplete') {
            console.log('⏳ Resultados incompletos, aguardando mais dados...');
            for (let retry = 0; retry < maxRetries; retry++) {
                await new Promise(resolve => setTimeout(resolve, delayMs));
                const retryResponse = await this.requestFlightsSky(path);
                if (retryResponse && retryResponse.data && retryResponse.data.itineraries) {
                    response = retryResponse;
                    const count = retryResponse.data.itineraries.length;
                    const status = retryResponse.data.context?.status || 'unknown';
                    console.log(`🔄 Retry ${retry + 1}/${maxRetries}: ${count} itinerários, status=${status}`);
                    if (status === 'complete') break;
                }
            }
        }

        return response;
    }

    // ============================================================
    //  CONVERSÃO DA RESPOSTA → FORMATO PADRÃO DO BACKEND
    // ============================================================

    /**
     * Converte resposta Flights Sky para o formato padrão do sistema.
     *
     * Estrutura da API:
     * { data: { itineraries: [{ id, price: { raw, formatted }, legs: [{
     *     origin, destination, departure, arrival, durationInMinutes,
     *     stopCount, carriers: { marketing: [{ alternateId, name, logoUrl }] },
     *     segments: [{ flightNumber, marketingCarrier, departure, arrival, ... }]
     * }] }] }, status: true }
     *
     * - Somente ida: cada itinerary tem 1 leg
     * - Ida e volta: cada itinerary tem 2 legs (leg[0]=ida, leg[1]=volta)
     */
    converterRespostaFlightsSky(response, params) {
        const voosIda = [];
        const voosVolta = [];

        // Resposta parcial (status incomplete) às vezes traz itineraries como objeto, não lista
        if (!Array.isArray(response?.data?.itineraries)) {
            return { ida: [], volta: [] };
        }

        response.data.itineraries.forEach((itin) => {
            try {
                const legs = itin.legs || [];
                if (legs.length === 0) return;

                const preco = itin.price ? itin.price.raw : 0;
                if (!preco) return;

                legs.forEach((leg, legIdx) => {
                    const tipo = legIdx === 0 ? 'ida' : 'volta';
                    const segments = leg.segments || [];
                    if (segments.length === 0) return;

                    const primeiroSeg = segments[0];

                    // Companhia aérea principal
                    const carrier = (leg.carriers?.marketing?.[0]) || {};
                    const companhiaCodigo = carrier.alternateId || primeiroSeg.marketingCarrier?.alternateId || '';
                    const companhiaNome = carrier.name || this.getNomeCompanhia(companhiaCodigo);

                    const pontosInfo = this.calcularPontos(preco, companhiaCodigo);

                    const origemCode = leg.origin?.displayCode || params.origem;
                    const destinoCode = leg.destination?.displayCode || params.destino;
                    const origemCidade = leg.origin?.city || leg.origin?.name || '';
                    const destinoCidade = leg.destination?.city || leg.destination?.name || '';

                    const partida = leg.departure || '';
                    const chegada = leg.arrival || '';
                    const duracaoMin = leg.durationInMinutes || 0;

                    const voo = {
                        id: `${itin.id}-${tipo}`,
                        companhia: {
                            codigo: companhiaCodigo,
                            nome: companhiaNome,
                            cor: this.getCorCompanhia(companhiaCodigo),
                            logo: carrier.logoUrl || null
                        },
                        numero: `${companhiaCodigo}${primeiroSeg.flightNumber || ''}`,
                        origem: {
                            codigo: origemCode,
                            cidade: origemCidade,
                            ...this.aeroportosBR[origemCode] || {}
                        },
                        destino: {
                            codigo: destinoCode,
                            cidade: destinoCidade,
                            ...this.aeroportosBR[destinoCode] || {}
                        },
                        partida: {
                            data: partida.split('T')[0] || '',
                            horario: (partida.split('T')[1] || '').substring(0, 5),
                            timestamp: partida
                        },
                        chegada: {
                            data: chegada.split('T')[0] || '',
                            horario: (chegada.split('T')[1] || '').substring(0, 5),
                            timestamp: chegada
                        },
                        duracao: {
                            total: duracaoMin,
                            texto: `${Math.floor(duracaoMin / 60)}h ${duracaoMin % 60}min`
                        },
                        escalas: leg.stopCount != null ? leg.stopCount : segments.length - 1,
                        classe: params.classe || 'economica',
                        preco: {
                            valor: preco,
                            moeda: 'BRL',
                            porPessoa: preco,
                            taxas: 52.05,
                            total: preco + 52.05
                        },
                        pontos: pontosInfo ? {
                            quantidade: pontosInfo.pontos,
                            programa: pontosInfo.programa,
                            taxaEmbarque: pontosInfo.taxaEmbarque,
                            valorEquivalente: pontosInfo.pontos * pontosInfo.valorPonto
                        } : null,
                        assentos: 9,
                        tipo,
                        fonte: 'skyscanner',
                        segmentos: segments.length > 1 ? segments.map(s => ({
                            companhia:  s.marketingCarrier?.alternateId || companhiaCodigo,
                            numeroVoo:  `${s.marketingCarrier?.alternateId || companhiaCodigo}${s.flightNumber || ''}`,
                            origem:     s.origin?.flightPlaceId || s.origin?.displayCode || '',
                            destino:    s.destination?.flightPlaceId || s.destination?.displayCode || '',
                            partida:    s.departure || '',
                            chegada:    s.arrival || '',
                            duracao:    s.durationInMinutes || 0
                        })) : undefined
                    };

                    if (tipo === 'ida') {
                        voosIda.push(voo);
                    } else {
                        voosVolta.push(voo);
                    }
                });
            } catch (e) {
                console.error('Erro ao converter itinerário Flights Sky:', e.message);
            }
        });

        // Deduplicar voos pelo número do voo + horário de partida (manter o mais barato)
        const deduplicar = (voos) => {
            const mapa = new Map();
            voos.forEach(voo => {
                const chave = `${voo.numero}-${voo.partida.horario}-${voo.origem.codigo}-${voo.destino.codigo}`;
                const existente = mapa.get(chave);
                if (!existente || voo.preco.valor < existente.preco.valor) {
                    mapa.set(chave, voo);
                }
            });
            return Array.from(mapa.values());
        };

        return { ida: deduplicar(voosIda), volta: deduplicar(voosVolta) };
    }

    // ============================================================
    //  CÁLCULO DE PONTOS / MILHAS
    // ============================================================

    calcularPontos(valorBRL, companhia) {
        const config = this.pontosConfig[companhia];
        if (!config) return null;

        let pontos = Math.ceil(valorBRL / config.valorPonto);
        pontos = Math.ceil(pontos / 1000) * 1000;
        if (pontos < config.minPontos) pontos = config.minPontos;

        return {
            pontos,
            programa: config.nome,
            taxaEmbarque: config.taxaEmbarque ? 52.05 : 0,
            valorPonto: config.valorPonto
        };
    }

    // ============================================================
    //  DADOS SIMULADOS (FALLBACK)
    // ============================================================

    gerarVoosSimulados(params) {
        // Detecta rota internacional: se origem ou destino não está na lista de aeroportos BR
        const isInternacional = !this.aeroportosBR[params.origem] || !this.aeroportosBR[params.destino];

        const companhiasDomesticas = [
            { codigo: 'LA', nome: 'LATAM Airlines', cor: '#1B0088' },
            { codigo: 'G3', nome: 'GOL Linhas Aéreas', cor: '#FF6600' },
            { codigo: 'AD', nome: 'Azul Linhas Aéreas', cor: '#0033A0' }
        ];

        // Para rotas internacionais, inclui LATAM (opera rotas BR-Europa/EUA) + cias internacionais
        const companhiasInternacionais = [
            { codigo: 'LA', nome: 'LATAM Airlines',      cor: '#1B0088' },
            { codigo: 'IB', nome: 'Iberia',              cor: '#DA291C' },
            { codigo: 'TP', nome: 'TAP Air Portugal',    cor: '#00A651' },
            { codigo: 'AF', nome: 'Air France',          cor: '#002157' },
            { codigo: 'AA', nome: 'American Airlines',   cor: '#0078D2' },
            { codigo: 'DL', nome: 'Delta Air Lines',     cor: '#003366' },
            { codigo: 'UA', nome: 'United Airlines',     cor: '#005DAA' },
            { codigo: 'KL', nome: 'KLM',                 cor: '#00A1E4' },
            { codigo: 'LH', nome: 'Lufthansa',           cor: '#05164D' },
            { codigo: 'BA', nome: 'British Airways',     cor: '#075AAA' },
            { codigo: 'VR', nome: 'Cabo Verde Airlines', cor: '#0A2F6B' },
        ];

        // Parceiros codeshare da LATAM (oneworld + parceiros bilaterais para rotas EUA/Europa)
        const codesharesLatam = {
            US: ['DL', 'AA', 'UA'],
            EU: ['IB', 'BA', 'AF', 'KL', 'LH'],
        };

        let companhias = isInternacional
            ? companhiasInternacionais.filter(c => c.codigo !== 'VR')
            : companhiasDomesticas;

        // Cabo Verde Airlines (VR) só entra nas rotas que envolvem Cabo Verde (RAI).
        const envolveCaboVerde = params.origem === 'RAI' || params.destino === 'RAI';
        if (envolveCaboVerde) {
            companhias = [companhiasInternacionais.find(c => c.codigo === 'VR'), ...companhias];
        }

        // Azul (AD) opera voos para Punta del Este (PDP). Inclui a Azul nas rotas
        // que envolvem PDP, sem afetar as demais rotas internacionais (Europa/EUA).
        const envolvePDP = params.origem === 'PDP' || params.destino === 'PDP';
        if (envolvePDP && !companhias.some(c => c.codigo === 'AD')) {
            companhias = [{ codigo: 'AD', nome: 'Azul Linhas Aéreas', cor: '#0033A0' }, ...companhias];
        }

        // Busca restrita a uma companhia: gera voos apenas dela.
        if (params.companhia) {
            const alvo = companhiasInternacionais.find(c => c.codigo === params.companhia)
                || companhiasDomesticas.find(c => c.codigo === params.companhia)
                || { codigo: params.companhia, nome: this.getNomeCompanhia(params.companhia), cor: this.getCorCompanhia(params.companhia) };
            companhias = [alvo];
        }

        // Detecta região do destino para escolher parceiros de codeshare LATAM coerentes.
        const aeroportosUS = new Set(['JFK','LGA','EWR','LAX','BUR','LGB','ORD','MDW','ATL','DFW','DAL','SFO','OAK','SJC','MCO','BOS','IAD','DCA','BWI','LAS','MIA','SEA','DEN','PHX','SAN','HNL','IAH']);
        const aeroportosEU = new Set(['LHR','LGW','STN','LCY','CDG','ORY','FRA','AMS','MAD','BCN','FCO','CIA','MXP','LIN','BGY','LIS','OPO','ZRH','SXB','MUC','DUB','BRU','VIE','CPH','ARN','HEL','SPU']);
        const destRegion = aeroportosUS.has(params.destino) ? 'US'
                         : aeroportosEU.has(params.destino) ? 'EU' : null;

        const horariosIda = ['06:00', '07:15', '08:30', '09:45', '10:15', '11:30', '12:45', '13:35', '14:00', '15:30', '16:45', '18:00', '19:15', '20:30', '21:45', '22:00'];
        const voos = [];
        const distanciaBase = this.calcularDistanciaAproximada(params.origem, params.destino);

        companhias.forEach(cia => {
            const numVoos = Math.floor(Math.random() * 4) + 5; // 5-8 voos por companhia

            for (let i = 0; i < numVoos; i++) {
                const horarioIdx = Math.floor(Math.random() * horariosIda.length);
                const horario = horariosIda[horarioIdx];
                const [horas, minutos] = horario.split(':').map(Number);

                const minDuracao = isInternacional ? 480 : 60;
                const maxDuracao = isInternacional ? 900 : 300;
                const duracaoMinutos = Math.max(minDuracao, Math.min(maxDuracao, distanciaBase * 0.5 + Math.random() * 60));
                const escalas = (isInternacional || distanciaBase > 2000) ? Math.floor(Math.random() * 2) : 0;

                const totalMinutosChegada = (horas || 0) * 60 + (minutos || 0) + Math.round(duracaoMinutos || 120) + ((escalas || 0) * 45);
                const chegadaHoras = Math.floor((totalMinutosChegada || 0) / 60) % 24;
                const chegadaMins = Math.round((totalMinutosChegada || 0) % 60);
                const diasAMais = Math.floor((totalMinutosChegada || 0) / (24 * 60));

                const horarioChegada = `${String(chegadaHoras).padStart(2, '0')}:${String(chegadaMins).padStart(2, '0')}`;
                const dataChegada = this.adicionarDias(params.dataIda, diasAMais);

                const multiplicadorClasse = params.classe === 'executiva' ? 2.5 : params.classe === 'primeira' ? 4 : 1;
                const precoBase = 200 + (distanciaBase * 0.15) + (Math.random() * 300);
                const preco = Math.round(precoBase * multiplicadorClasse * 100) / 100;

                const pontosInfo = this.calcularPontos(preco, cia.codigo);

                // Gera segmentos sintéticos quando há escalas
                const partTs   = this.criarTimestamp(params.dataIda, horario);
                const chegaTs  = this.criarTimestamp(dataChegada, horarioChegada);
                // addMin: trata iso como UTC para aritmética, retorna string sem Z
                const addMin = (iso, m) => {
                    const base = iso.includes('Z') ? new Date(iso) : new Date(iso + '+00:00');
                    base.setTime(base.getTime() + m * 60000);
                    const pad = n => String(n).padStart(2, '0');
                    return `${base.getUTCFullYear()}-${pad(base.getUTCMonth()+1)}-${pad(base.getUTCDate())}T${pad(base.getUTCHours())}:${pad(base.getUTCMinutes())}:00`;
                };
                let segmentosSimulados = undefined;
                if (escalas > 0) {
                    // Hubs domésticos para voos nacionais; hubs internacionais para voos internacionais
                    const hubsOpts = isInternacional
                        ? ['GRU', 'MAD', 'LIS', 'OPO', 'CDG', 'MIA', 'LHR']
                            .filter(h => h !== params.origem && h !== params.destino)
                        : ['GRU', 'BSB', 'VCP', 'SSA', 'FOR']
                            .filter(h => h !== params.origem && h !== params.destino);
                    const numHubs = Math.min(escalas, hubsOpts.length);
                    const connMin = 45;
                    const dur = Math.round(duracaoMinutos || 180);
                    const segDur = Math.round((dur - connMin * numHubs) / (numHubs + 1));
                    const route = [params.origem, ...hubsOpts.slice(0, numHubs), params.destino];
                    let t = partTs;
                    segmentosSimulados = [];
                    for (let si = 0; si < route.length - 1; si++) {
                        const tStart = t;
                        const tEnd = si === route.length - 2 ? chegaTs : addMin(t, segDur);
                        segmentosSimulados.push({
                            companhia: cia.codigo,
                            numeroVoo: `${cia.codigo}${Math.floor(Math.random() * 9000) + 1000}`,
                            origem:    route[si],
                            destino:   route[si + 1],
                            partida:   tStart,
                            chegada:   tEnd,
                            duracao:   segDur
                        });
                        if (si < route.length - 2) t = addMin(tEnd, connMin);
                    }
                }

                // Codeshare LATAM operado por parceiro (Delta/AA/United nos EUA; Iberia/BA/AF/KL/LH na Europa)
                let operadoPor = null;
                if (cia.codigo === 'LA' && destRegion && codesharesLatam[destRegion] && Math.random() < 0.4) {
                    const parceiros = codesharesLatam[destRegion];
                    const pcode = parceiros[Math.floor(Math.random() * parceiros.length)];
                    const parceiro = companhiasInternacionais.find(c => c.codigo === pcode);
                    if (parceiro) operadoPor = { codigo: parceiro.codigo, nome: parceiro.nome };
                }

                voos.push({
                    id: `${cia.codigo}-${Date.now()}-${i}`,
                    companhia: { codigo: cia.codigo, nome: cia.nome, cor: cia.cor },
                    operadoPor,
                    numero: `${cia.codigo}${Math.floor(Math.random() * 9000) + 1000}`,
                    origem: {
                        codigo: params.origem,
                        ...this.aeroportosBR[params.origem] || { cidade: params.origem, nome: '', uf: '' }
                    },
                    destino: {
                        codigo: params.destino,
                        ...this.aeroportosBR[params.destino] || { cidade: params.destino, nome: '', uf: '' }
                    },
                    partida: {
                        data: params.dataIda,
                        horario: horario,
                        timestamp: partTs
                    },
                    chegada: {
                        data: dataChegada,
                        horario: horarioChegada,
                        timestamp: chegaTs
                    },
                    duracao: {
                        total: Math.round(duracaoMinutos || 120),
                        texto: `${Math.floor((duracaoMinutos || 120) / 60)}h ${Math.round((duracaoMinutos || 120) % 60)}min`
                    },
                    escalas,
                    classe: params.classe || 'economica',
                    preco: {
                        valor: preco,
                        moeda: 'BRL',
                        porPessoa: preco,
                        taxas: 52.05,
                        total: preco + 52.05
                    },
                    pontos: pontosInfo ? {
                        quantidade: pontosInfo.pontos,
                        programa: pontosInfo.programa,
                        taxaEmbarque: pontosInfo.taxaEmbarque,
                        valorEquivalente: pontosInfo.pontos * pontosInfo.valorPonto
                    } : null,
                    assentos: Math.floor(Math.random() * 15) + 1,
                    tipo: params.tipo || 'ida',
                    segmentos: segmentosSimulados
                });
            }
        });

        // Injeta voos LATAM-codeshare garantidos em horários estratégicos para
        // rotas internacionais BR→US/EU com 2 paradas. Cobre cenários reais:
        // LATAM voo LA com hub em GRU + parceiro operando trecho transcontinental.
        if (isInternacional && destRegion && Math.abs(distanciaBase) > 4000) {
            const ciaLA = companhias.find(c => c.codigo === 'LA');
            const parceiros = codesharesLatam[destRegion] || [];
            const horariosCodeshare = ['13:35', '09:20', '21:10'];

            horariosCodeshare.forEach((hPart, idx) => {
                const parceiroCode = parceiros[idx % parceiros.length];
                const parceiro = companhiasInternacionais.find(c => c.codigo === parceiroCode);
                if (!ciaLA || !parceiro) return;

                const [hh, mm] = hPart.split(':').map(Number);
                // Rotas longas BR-US/EU com 2 paradas: ~18-24h totais
                const duracaoMin = 1080 + Math.floor(Math.random() * 360);
                const totalMin = hh * 60 + mm + duracaoMin + 90; // +90 conexões
                const cHoras = Math.floor(totalMin / 60) % 24;
                const cMins = totalMin % 60;
                const diasAMais = Math.floor(totalMin / (24 * 60));
                const dataChegada = this.adicionarDias(params.dataIda, diasAMais);
                const horarioChegada = `${String(cHoras).padStart(2,'0')}:${String(cMins).padStart(2,'0')}`;
                const partTs = this.criarTimestamp(params.dataIda, hPart);
                const chegaTs = this.criarTimestamp(dataChegada, horarioChegada);

                const hub1 = 'GRU';
                const hub2 = destRegion === 'US' ? 'MIA' : 'MAD';
                if (hub1 === params.origem || hub2 === params.destino) return;

                const addMin = (iso, m) => {
                    const base = iso.includes('Z') ? new Date(iso) : new Date(iso + '+00:00');
                    base.setTime(base.getTime() + m * 60000);
                    const pad = n => String(n).padStart(2,'0');
                    return `${base.getUTCFullYear()}-${pad(base.getUTCMonth()+1)}-${pad(base.getUTCDate())}T${pad(base.getUTCHours())}:${pad(base.getUTCMinutes())}:00`;
                };

                const segDur = Math.floor((duracaoMin - 90) / 3);
                const seg1End = addMin(partTs, segDur);
                const seg2Start = addMin(seg1End, 45);
                const seg2End = addMin(seg2Start, segDur);
                const seg3Start = addMin(seg2End, 45);

                const preco = Math.round((1800 + Math.random() * 1500) * 100) / 100;
                const pontosInfo = this.calcularPontos(preco, 'LA');

                voos.push({
                    id: `LA-codeshare-${parceiro.codigo}-${hPart.replace(':','')}-${Date.now()}`,
                    companhia: { codigo: 'LA', nome: 'LATAM Airlines', cor: '#1B0088' },
                    operadoPor: { codigo: parceiro.codigo, nome: parceiro.nome },
                    numero: `LA${Math.floor(Math.random() * 9000) + 1000}`,
                    origem:  { codigo: params.origem,  ...this.aeroportosBR[params.origem]  || { cidade: params.origem,  nome: '', uf: '' } },
                    destino: { codigo: params.destino, ...this.aeroportosBR[params.destino] || { cidade: params.destino, nome: '', uf: '' } },
                    partida: { data: params.dataIda,  horario: hPart, timestamp: partTs },
                    chegada: { data: dataChegada,     horario: horarioChegada, timestamp: chegaTs },
                    duracao: { total: duracaoMin, texto: `${Math.floor(duracaoMin/60)}h ${duracaoMin % 60}min` },
                    escalas: 2,
                    classe: params.classe || 'economica',
                    preco: { valor: preco, moeda: 'BRL', porPessoa: preco, taxas: 52.05, total: preco + 52.05 },
                    pontos: pontosInfo ? {
                        quantidade: pontosInfo.pontos, programa: pontosInfo.programa,
                        taxaEmbarque: pontosInfo.taxaEmbarque, valorEquivalente: pontosInfo.pontos * pontosInfo.valorPonto
                    } : null,
                    assentos: Math.floor(Math.random() * 9) + 1,
                    tipo: params.tipo || 'ida',
                    segmentos: [
                        { companhia: 'LA',                numeroVoo: `LA${Math.floor(Math.random()*9000)+1000}`, origem: params.origem, destino: hub1,           partida: partTs,    chegada: seg1End,  duracao: segDur },
                        { companhia: parceiro.codigo,     numeroVoo: `${parceiro.codigo}${Math.floor(Math.random()*9000)+100}`, origem: hub1,         destino: hub2,           partida: seg2Start, chegada: seg2End,  duracao: segDur },
                        { companhia: parceiro.codigo,     numeroVoo: `${parceiro.codigo}${Math.floor(Math.random()*9000)+100}`, origem: hub2,         destino: params.destino, partida: seg3Start, chegada: chegaTs,  duracao: segDur },
                    ]
                });
            });
        }

        // Voos reais conhecidos por rota (observados em buscas anteriores).
        // Injetados sempre que a rota bate, com horários e durações fiéis.
        const rotaKey = params.tipo === 'volta'
            ? `${params.destino}-${params.origem}`
            : `${params.origem}-${params.destino}`;
        const rotaAtual = `${params.origem}-${params.destino}`;
        const voosConhecidos = (this.voosReais || {})[rotaAtual] || [];

        voosConhecidos.forEach((v, idx) => {
            // Calcula timestamps
            const partTs = this.criarTimestamp(params.dataIda, v.partida);
            const diasChegada = v.diasChegada || 0;
            const dataChegada = this.adicionarDias(params.dataIda, diasChegada);
            const chegaTs = this.criarTimestamp(dataChegada, v.chegada);

            // Duração calculada do início ao fim
            const [hP, mP] = v.partida.split(':').map(Number);
            const [hC, mC] = v.chegada.split(':').map(Number);
            const duracaoMin = (diasChegada * 24 * 60) + (hC * 60 + mC) - (hP * 60 + mP);

            const cia = companhiasInternacionais.find(c => c.codigo === v.cia) || companhiasDomesticas.find(c => c.codigo === v.cia);
            if (!cia) return;
            const operadoPor = v.operadoPor
                ? (companhiasInternacionais.find(c => c.codigo === v.operadoPor) || { codigo: v.operadoPor, nome: v.operadoPor })
                : null;

            const preco = v.preco || Math.round((1500 + Math.random() * 1500) * 100) / 100;
            const pontosInfo = this.calcularPontos(preco, v.cia);

            voos.push({
                id: `LA-real-${rotaAtual}-${v.partida.replace(':','')}-${idx}`,
                companhia: { codigo: cia.codigo, nome: cia.nome, cor: cia.cor },
                operadoPor: operadoPor ? { codigo: operadoPor.codigo, nome: operadoPor.nome } : null,
                numero:  v.numero || `${v.cia}${Math.floor(Math.random() * 9000) + 1000}`,
                origem:  { codigo: params.origem,  ...this.aeroportosBR[params.origem]  || { cidade: params.origem,  nome: '', uf: '' } },
                destino: { codigo: params.destino, ...this.aeroportosBR[params.destino] || { cidade: params.destino, nome: '', uf: '' } },
                partida: { data: params.dataIda,  horario: v.partida, timestamp: partTs },
                chegada: { data: dataChegada,     horario: v.chegada, timestamp: chegaTs },
                duracao: { total: duracaoMin, texto: `${Math.floor(duracaoMin/60)}h ${String(duracaoMin % 60).padStart(2,'0')}min` },
                escalas: v.escalas ?? 2,
                classe: params.classe || 'economica',
                preco: { valor: preco, moeda: 'BRL', porPessoa: preco, taxas: 52.05, total: preco + 52.05 },
                pontos: pontosInfo ? {
                    quantidade: pontosInfo.pontos, programa: pontosInfo.programa,
                    taxaEmbarque: pontosInfo.taxaEmbarque, valorEquivalente: pontosInfo.pontos * pontosInfo.valorPonto
                } : null,
                assentos: Math.floor(Math.random() * 9) + 1,
                tipo: params.tipo || 'ida',
                segmentos: v.segmentos || undefined,
            });
        });

        voos.sort((a, b) => a.preco.valor - b.preco.valor);
        return voos;
    }

    // ============================================================
    //  UTILITÁRIOS
    // ============================================================

    criarTimestamp(data, horario) {
        if (!data || !horario) return '';
        // Retorna string sem fuso horário para evitar conversão UTC no browser
        return `${data}T${horario}:00`;
    }

    adicionarDias(data, dias) {
        if (!dias) return data;
        try {
            const [y, m, d] = data.split('-').map(Number);
            const dt = new Date(Date.UTC(y, m - 1, d + dias));
            if (isNaN(dt.getTime())) return data;
            const pad = n => String(n).padStart(2, '0');
            return `${dt.getUTCFullYear()}-${pad(dt.getUTCMonth()+1)}-${pad(dt.getUTCDate())}`;
        } catch (e) {
            return data;
        }
    }

    calcularDistanciaAproximada(origem, destino) {
        const coords = {
            'GRU': { lat: -23.43, lon: -46.47 }, 'CGH': { lat: -23.62, lon: -46.65 },
            'GIG': { lat: -22.81, lon: -43.25 }, 'SDU': { lat: -22.91, lon: -43.16 },
            'BSB': { lat: -15.87, lon: -47.92 }, 'CNF': { lat: -19.63, lon: -43.97 },
            'SSA': { lat: -12.91, lon: -38.33 }, 'REC': { lat: -8.13, lon: -34.92 },
            'FOR': { lat: -3.78, lon: -38.53 },  'POA': { lat: -29.99, lon: -51.17 },
            'CWB': { lat: -25.53, lon: -49.17 }, 'VCP': { lat: -23.01, lon: -47.13 },
            'FLN': { lat: -27.67, lon: -48.55 }, 'MAO': { lat: -3.04, lon: -60.05 },
            'NVT': { lat: -26.88, lon: -48.65 },
            'IMP': { lat: -5.53, lon: -47.46 },
            'BEL': { lat: -1.38, lon: -48.48 },  'NAT': { lat: -5.91, lon: -35.25 },
            'MCZ': { lat: -9.51, lon: -35.79 },  'VIX': { lat: -20.26, lon: -40.29 },
            'PNZ': { lat: -9.36, lon: -40.56 },
            'CGB': { lat: -15.65, lon: -56.12 }, 'GYN': { lat: -16.63, lon: -49.22 },
            'MIA': { lat: 25.79, lon: -80.29 },  'JFK': { lat: 40.64, lon: -73.78 },
            'LGA': { lat: 40.78, lon: -73.87 },  'EWR': { lat: 40.69, lon: -74.17 },
            'LAX': { lat: 33.94, lon: -118.41 }, 'LAS': { lat: 36.08, lon: -115.15 },
            'ORD': { lat: 41.98, lon: -87.91 },  'DFW': { lat: 32.90, lon: -97.04 },
            'ATL': { lat: 33.64, lon: -84.43 },  'SFO': { lat: 37.62, lon: -122.38 },
            'BOS': { lat: 42.36, lon: -71.01 },  'MCO': { lat: 28.43, lon: -81.31 },
            'IAD': { lat: 38.95, lon: -77.46 },  'SEA': { lat: 47.45, lon: -122.31 },
            'DEN': { lat: 39.86, lon: -104.67 }, 'PHX': { lat: 33.43, lon: -112.01 },
            'CDG': { lat: 49.01, lon: 2.55 },    'LHR': { lat: 51.47, lon: -0.46 },
            'FCO': { lat: 41.80, lon: 12.25 },   'MAD': { lat: 40.47, lon: -3.56 },
            'LIS': { lat: 38.77, lon: -9.13 },   'OPO': { lat: 41.24, lon: -8.68 },
            'SPU': { lat: 43.54, lon: 16.30 },
            'AMS': { lat: 52.31, lon: 4.76 },    'FRA': { lat: 50.04, lon: 8.56 },
            'BCN': { lat: 41.30, lon: 2.08 },    'MXP': { lat: 45.63, lon: 8.72 },
            'ZRH': { lat: 47.46, lon: 8.55 },    'RAI': { lat: 14.94, lon: -23.49 },
            'EZE': { lat: -34.82, lon: -58.54 }, 'SCL': { lat: -33.39, lon: -70.79 }
        };

        const c1 = coords[origem];
        const c2 = coords[destino];
        if (!c1 || !c2) return 1000;

        const R = 6371;
        const dLat = (c2.lat - c1.lat) * Math.PI / 180;
        const dLon = (c2.lon - c1.lon) * Math.PI / 180;
        const a = Math.sin(dLat / 2) ** 2 +
            Math.cos(c1.lat * Math.PI / 180) * Math.cos(c2.lat * Math.PI / 180) *
            Math.sin(dLon / 2) ** 2;
        const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
        return Math.round(R * c);
    }

    getNomeCompanhia(codigo) {
        const nomes = {
            'LA': 'LATAM Airlines', 'JJ': 'LATAM Airlines',
            'G3': 'GOL Linhas Aéreas', 'AD': 'Azul Linhas Aéreas',
            'AA': 'American Airlines', 'UA': 'United Airlines',
            'DL': 'Delta Air Lines', 'TP': 'TAP Portugal',
            'IB': 'Iberia', 'AF': 'Air France',
            'LH': 'Lufthansa', 'BA': 'British Airways',
            'AV': 'Avianca', 'CM': 'Copa Airlines',
            'AR': 'Aerolíneas Argentinas', 'VR': 'Cabo Verde Airlines'
        };
        return nomes[codigo] || codigo;
    }

    getCorCompanhia(codigo) {
        const cores = {
            'LA': '#1B0088', 'JJ': '#1B0088',
            'G3': '#FF6600', 'AD': '#0033A0',
            'AA': '#0078D2', 'UA': '#002244',
            'DL': '#003366', 'TP': '#00A651',
            'IB': '#DA291C', 'AF': '#002157',
            'LH': '#05164D', 'BA': '#075AAA',
            'AV': '#DA291C', 'CM': '#003876',
            'AR': '#1E90FF', 'VR': '#0A2F6B'
        };
        return cores[codigo] || '#666666';
    }

    // ============================================================
    //  VOOS CONHECIDOS — injetados independente de APIs
    // ============================================================

    /**
     * Converte entradas de voosReais para o formato padrão de voo.
     * Chamado tanto no fallback simulado quanto na busca principal com dados reais.
     */
    gerarVoosConhecidosPorRota(params, tipo) {
        const rotaAtual = `${params.origem}-${params.destino}`;
        const voosConhecidos = (this.voosReais || {})[rotaAtual] || [];
        if (voosConhecidos.length === 0) return [];

        const companhiasDomesticas = [
            { codigo: 'LA', nome: 'LATAM Airlines', cor: '#1B0088' },
            { codigo: 'G3', nome: 'GOL Linhas Aéreas', cor: '#FF6600' },
            { codigo: 'AD', nome: 'Azul Linhas Aéreas', cor: '#0033A0' }
        ];
        const companhiasInternacionais = [
            { codigo: 'LA', nome: 'LATAM Airlines', cor: '#1B0088' },
            { codigo: 'IB', nome: 'Iberia', cor: '#DA291C' },
            { codigo: 'TP', nome: 'TAP Air Portugal', cor: '#00A651' },
            { codigo: 'AF', nome: 'Air France', cor: '#002157' },
            { codigo: 'AA', nome: 'American Airlines', cor: '#0078D2' },
            { codigo: 'VR', nome: 'Cabo Verde Airlines', cor: '#0A2F6B' },
        ];

        return voosConhecidos.map((v, idx) => {
            const partTs = this.criarTimestamp(params.dataIda, v.partida);
            const diasChegada = v.diasChegada || 0;
            const dataChegada = this.adicionarDias(params.dataIda, diasChegada);
            const chegaTs = this.criarTimestamp(dataChegada, v.chegada);

            const [hP, mP] = v.partida.split(':').map(Number);
            const [hC, mC] = v.chegada.split(':').map(Number);
            const duracaoMin = (diasChegada * 24 * 60) + (hC * 60 + mC) - (hP * 60 + mP);

            const cia = companhiasInternacionais.find(c => c.codigo === v.cia) || companhiasDomesticas.find(c => c.codigo === v.cia);
            if (!cia) return null;

            const preco = v.preco || Math.round((1200 + Math.random() * 800) * 100) / 100;
            const pontosInfo = this.calcularPontos(preco, v.cia);

            return {
                id: `real-${rotaAtual}-${v.partida.replace(':','')}-${idx}`,
                companhia: { codigo: cia.codigo, nome: cia.nome, cor: cia.cor },
                operadoPor: null,
                numero: v.numero || `${v.cia}${Math.floor(Math.random() * 9000) + 1000}`,
                origem:  { codigo: params.origem,  ...this.aeroportosBR[params.origem]  || { cidade: params.origem,  nome: '', uf: '' } },
                destino: { codigo: params.destino, ...this.aeroportosBR[params.destino] || { cidade: params.destino, nome: '', uf: '' } },
                partida: { data: params.dataIda, horario: v.partida, timestamp: partTs },
                chegada: { data: dataChegada,    horario: v.chegada, timestamp: chegaTs },
                duracao: { total: duracaoMin, texto: `${Math.floor(duracaoMin/60)}h ${String(duracaoMin % 60).padStart(2,'0')}min` },
                escalas: v.escalas ?? 1,
                classe: params.classe || 'economica',
                preco: { valor: preco, moeda: 'BRL', porPessoa: preco, taxas: 52.05, total: preco + 52.05 },
                pontos: pontosInfo ? {
                    quantidade: pontosInfo.pontos, programa: pontosInfo.programa,
                    taxaEmbarque: pontosInfo.taxaEmbarque, valorEquivalente: pontosInfo.pontos * pontosInfo.valorPonto
                } : null,
                assentos: Math.floor(Math.random() * 9) + 1,
                tipo: tipo || 'ida',
                fonte: 'catalogo',
                segmentos: v.segmentos && v.segmentos.length > 0 ? v.segmentos : undefined,
            };
        }).filter(Boolean);
    }

    // ============================================================
    //  BUSCA PRINCIPAL
    // ============================================================

    async buscarVoos(params) {
        console.log('🔍 Buscando voos:', params);

        // Conjunto completo de aeroportos brasileiros para detecção de rota doméstica.
        // Evita falsos negativos com aeroportos fora do aeroportosBR (lookup de nome).
        const AEROPORTOS_BR = new Set([
            'GRU','CGH','GIG','SDU','BSB','CNF','BHZ','SSA','REC','FOR','POA','CWB',
            'VCP','FLN','MAO','BEL','NAT','MCZ','VIX','CGB','GYN','OPS','JPA','THE',
            'SLZ','MGF','LDB','UDI','PMW','PVH','RBR','MCP','STM','IMP','IOS','PNZ',
            'AJU','JOI','NVT','BPS','CFB','PPB','IGU','XAP','CXJ','CAC','PHB','CPV',
            'PET','CCM','MOC','RAO','SJP','PLU','GVR','IPN','TFF','ERN','ALT','RVD',
            'OYK','SFK','MQH','STZ','PIN','JCB','CLV','PPY','BVB','CGR','TJL','PBQ'
        ]);

        // Rota 100% doméstica: ambos origem e destino em aeroportos BR.
        // Nessas rotas, APIs externas podem retornar voos codeshare em
        // companhias estrangeiras (IB, AF, TP, DL, AA...). Filtramos para
        // manter apenas as companhias que realmente operam voos domésticos BR.
        const isDomestico = AEROPORTOS_BR.has(params.origem) && AEROPORTOS_BR.has(params.destino);
        const ciasDomesticas = new Set(['LA', 'G3', 'AD', 'JJ', '2Z', 'M3', 'IZ', 'O6']);
        const filtrarDomestico = (voos) => {
            if (!isDomestico || !Array.isArray(voos)) return voos || [];
            return voos.filter(v => {
                const codigo = String(v?.companhia?.codigo || v?.companhia || '').toUpperCase();
                return ciasDomesticas.has(codigo);
            });
        };

        const resultado = {
            ida: [],
            volta: [],
            filtros: {
                companhias: [],
                precoMin: 0,
                precoMax: 0,
                duracaoMin: 0,
                duracaoMax: 0
            },
            meta: {
                origem: params.origem,
                destino: params.destino,
                dataIda: params.dataIda,
                dataVolta: params.dataVolta,
                passageiros: {
                    adultos: params.adultos || 1,
                    criancas: params.criancas || 0,
                    bebes: params.bebes || 0
                },
                classe: params.classe || 'economica',
                fonte: 'simulado'
            }
        };

        // Mescla listas de voos removendo codeshares duplicados.
        // Chave inclui companhia para preservar voos reais de cias diferentes no mesmo horário.
        // Preferência: Skyscanner (preço real) > Travelpayouts > Airlabs > AviationStack.
        const mergeVoos = (listas) => {
            const seen = new Map(); // chave → voo preferido
            const fonteOrder = ['google_flights', 'smiles', 'iberia', 'skyscanner', 'travelpayouts', 'airlabs', 'aviationstack'];
            const prioFonte = (f) => { const i = fonteOrder.indexOf(f); return i === -1 ? 99 : i; };
            // Qualidade do detalhe das escalas: 0 = sem segmentos, 1 = só aeroportos, 2 = com horários
            const qualSegs = (v) => {
                const s = Array.isArray(v?.segmentos) ? v.segmentos : [];
                if (s.length < 2) return 0;
                return s.every(x => x.partida && x.chegada) ? 2 : 1;
            };
            for (const lista of listas) {
                if (!Array.isArray(lista)) continue;
                for (const v of lista) {
                    const cia = String(v?.companhia?.codigo || '').toUpperCase();
                    // Inclui escalas e horário de chegada na chave: voo direto x conexão, e conexões
                    // diferentes a partir do mesmo 1º voo (chegando 11:00 ou 19:05), são produtos distintos
                    const escalasV = v.escalas ?? 0;
                    const chave = `${v.origem?.codigo}-${v.destino?.codigo}-${v.partida?.horario}-${cia}-${escalasV}-${v.chegada?.horario || ''}`;
                    const existing = seen.get(chave);
                    if (!existing) { seen.set(chave, v); continue; }
                    const [fica, sai] = prioFonte(v.fonte) < prioFonte(existing.fonte) ? [v, existing] : [existing, v];
                    // Mantém o voo da fonte preferida, mas aproveita o detalhe de escalas
                    // da duplicata quando ele é mais completo (ex.: Smiles sem horários x Google)
                    if (escalasV > 0 && qualSegs(sai) > qualSegs(fica)) fica.segmentos = sai.segmentos;
                    seen.set(chave, fica);
                }
            }
            return Array.from(seen.values()).sort((a, b) => a.preco.valor - b.preco.valor);
        };

        try {
            // Executa todas as fontes em paralelo para maximizar cobertura de rotas.
            // SerpAPI (Google Flights) é a FONTE PRIMÁRIA — preços e horários reais.
            // Amadeus é a fonte secundária gratuita (cobre quando a cota do SerpAPI esgota).
            console.log('✈️ Buscando em paralelo: Google Flights (SerpAPI) + Smiles + Iberia + Skyscanner + Travelpayouts + Airlabs + AviationStack...');
            const voltaParams = params.dataVolta
                ? { ...params, origem: params.destino, destino: params.origem, dataIda: params.dataVolta }
                : null;

            // Iberia só opera rotas internacionais — não buscar em voos 100% domésticos BR
            const iberiaBuscarIda  = iberiaService.isConfigured() && !isDomestico ? iberiaService.buscarVoos(params) : Promise.resolve(null);

            // Amadeus removida: o portal Self-Service foi descomissionado em 17/07/2026
            // e test.api.amadeus.com não resolve mais em DNS — era ENOTFOUND garantido
            // a cada busca. Reativar exige credencial Enterprise e novo host.
            const [spRes, tpRes, alRes, asRes, fsIdaRes, fsVoltaRes, smIdaRes, smVoltaRes, ibRes] = await Promise.allSettled([
                serpApiService.isConfigured()       ? serpApiService.buscarVoos(params)       : Promise.resolve(null),
                travelpayoutsService.isConfigured() ? travelpayoutsService.buscarVoos(params) : Promise.resolve(null),
                airlabsService.isConfigured()       ? airlabsService.buscarVoos(params)       : Promise.resolve(null),
                aviationstackService.isConfigured() ? aviationstackService.buscarVoos(params) : Promise.resolve(null),
                this.rapidApi.key ? this.buscarFlightsSky(params) : Promise.resolve(null),
                (this.rapidApi.key && voltaParams) ? this.buscarFlightsSky(voltaParams) : Promise.resolve(null),
                smilesService.buscarVoos(params),
                voltaParams ? smilesService.buscarVoos({ ...voltaParams, tipo: 'volta' }) : Promise.resolve(null),
                iberiaBuscarIda,
            ]);

            const spResult    = spRes.status      === 'fulfilled' ? spRes.value      : null;
            const tpResult    = tpRes.status      === 'fulfilled' ? tpRes.value      : null;
            const alResult    = alRes.status      === 'fulfilled' ? alRes.value      : null;
            const asResult    = asRes.status      === 'fulfilled' ? asRes.value      : null;
            const fsIdaResp   = fsIdaRes.status   === 'fulfilled' ? fsIdaRes.value   : null;
            const fsVoltaResp = fsVoltaRes.status  === 'fulfilled' ? fsVoltaRes.value  : null;
            const smIdaResult  = smIdaRes.status  === 'fulfilled' ? smIdaRes.value   : null;
            const smVoltaResult = smVoltaRes.status === 'fulfilled' ? smVoltaRes.value : null;
            const ibResult     = ibRes.status      === 'fulfilled' ? ibRes.value      : null;

            if (spRes.status      === 'rejected') console.log('⚠️ Google Flights (SerpAPI) falhou:', spRes.reason?.message);
            if (tpRes.status      === 'rejected') console.log('⚠️ Travelpayouts falhou:', tpRes.reason?.message);
            if (alRes.status      === 'rejected') console.log('⚠️ Airlabs falhou:', alRes.reason?.message);
            if (asRes.status      === 'rejected') console.log('⚠️ AviationStack falhou:', asRes.reason?.message);
            if (fsIdaRes.status   === 'rejected') console.log('⚠️ Flights Sky (ida) falhou:', fsIdaRes.reason?.message);
            if (fsVoltaRes.status === 'rejected') console.log('⚠️ Flights Sky (volta) falhou:', fsVoltaRes.reason?.message);
            if (smIdaRes.status   === 'rejected') console.log('⚠️ Smiles (ida) falhou:', smIdaRes.reason?.message);
            if (smVoltaRes.status === 'rejected') console.log('⚠️ Smiles (volta) falhou:', smVoltaRes.reason?.message);
            if (ibRes.status      === 'rejected') console.log('⚠️ Iberia falhou:', ibRes.reason?.message);

            // Converte respostas Flights Sky
            const fsIdaConv  = fsIdaResp  ? this.converterRespostaFlightsSky(fsIdaResp,  params)      : { ida: [] };
            const fsVoltaConv = fsVoltaResp ? this.converterRespostaFlightsSky(fsVoltaResp, voltaParams) : { ida: [] };
            if (fsIdaConv.ida.length > 0)   console.log(`✅ Flights Sky: ${fsIdaConv.ida.length} voos de ida`);
            if (fsVoltaConv.ida.length > 0)  console.log(`✅ Flights Sky: ${fsVoltaConv.ida.length} voos de volta`);

            if (spResult?.ida?.length > 0)     console.log(`✅ Google Flights (SerpAPI): ${spResult.ida.length} voos de ida`);
            if (spResult?.volta?.length > 0)    console.log(`✅ Google Flights (SerpAPI): ${spResult.volta.length} voos de volta`);
            if (smIdaResult?.ida?.length > 0)   console.log(`✅ Smiles: ${smIdaResult.ida.length} voos de ida`);
            if (smVoltaResult?.ida?.length > 0) console.log(`✅ Smiles: ${smVoltaResult.ida.length} voos de volta`);
            if (ibResult?.ida?.length > 0)      console.log(`✅ Iberia: ${ibResult.ida.length} voos de ida`);
            if (ibResult?.volta?.length > 0)    console.log(`✅ Iberia: ${ibResult.volta.length} voos de volta`);

            const fontes = [];
            const idaListas  = [];
            const voltaListas = [];

            if (spResult?.ida?.length > 0)     { idaListas.push(filtrarDomestico(spResult.ida)); voltaListas.push(filtrarDomestico(spResult.volta || [])); fontes.push('google_flights'); }
            if (smIdaResult?.ida?.length > 0)   { idaListas.push(smIdaResult.ida); fontes.push('smiles'); }
            if (smVoltaResult?.ida?.length > 0)  { voltaListas.push(smVoltaResult.ida); }
            if (ibResult?.ida?.length > 0)       { idaListas.push(ibResult.ida);  fontes.push('iberia'); }
            if (ibResult?.volta?.length > 0)     { voltaListas.push(ibResult.volta); }
            if (fsIdaConv.ida.length > 0)        { idaListas.push(filtrarDomestico(fsIdaConv.ida)); fontes.push('skyscanner'); }
            if (fsVoltaConv.ida.length > 0)      { voltaListas.push(filtrarDomestico(fsVoltaConv.ida)); }
            if (tpResult?.ida?.length > 0)       { idaListas.push(filtrarDomestico(tpResult.ida));  voltaListas.push(filtrarDomestico(tpResult.volta || [])); fontes.push('travelpayouts'); }
            if (alResult?.ida?.length > 0)       { idaListas.push(filtrarDomestico(alResult.ida));  voltaListas.push(filtrarDomestico(alResult.volta || [])); fontes.push('airlabs'); }
            if (asResult?.ida?.length > 0)       { idaListas.push(filtrarDomestico(asResult.ida));  voltaListas.push(filtrarDomestico(asResult.volta || [])); fontes.push('aviationstack'); }

            if (idaListas.length > 0) {
                resultado.ida   = mergeVoos(idaListas);
                resultado.volta = mergeVoos(voltaListas);
                resultado.meta.fonte = fontes[0];
                resultado.meta.fontesTodas = fontes.join('+');
                console.log(`✅ ${resultado.ida.length} voos de ida e ${resultado.volta.length} de volta (fontes: ${resultado.meta.fontesTodas})`);
            }

            // Fallback: dados simulados para ida
            if (resultado.ida.length === 0) {
                resultado.ida = this.gerarVoosSimulados({ ...params, tipo: 'ida' });
                resultado.meta.fonte = 'simulado';
                console.log(`✅ ${resultado.ida.length} voos simulados gerados (ida)`);
            }

            // Fallback: dados simulados para volta
            if (params.dataVolta && resultado.volta.length === 0) {
                resultado.volta = this.gerarVoosSimulados({
                    origem: params.destino,
                    destino: params.origem,
                    dataIda: params.dataVolta,
                    classe: params.classe,
                    adultos: params.adultos,
                    criancas: params.criancas,
                    bebes: params.bebes,
                    tipo: 'volta'
                });
                resultado.volta.forEach(v => v.tipo = 'volta');
            }

            // Injeta voos do catálogo APÓS fallbacks para não suprimir voos simulados.
            // mergeVoos deduplica: se API/simulado já retornou o mesmo horário+cia, catálogo é ignorado.
            const voosConhecidosIda = this.gerarVoosConhecidosPorRota(params, 'ida');
            if (voosConhecidosIda.length > 0) {
                const antesIda = resultado.ida.length;
                resultado.ida = mergeVoos([resultado.ida, voosConhecidosIda]);
                const adicionados = resultado.ida.length - antesIda;
                if (adicionados > 0) console.log(`📋 Catálogo ${params.origem}-${params.destino}: +${adicionados} voo(s), total ${resultado.ida.length}`);
            }
            if (voltaParams) {
                const voosConhecidosVolta = this.gerarVoosConhecidosPorRota(voltaParams, 'volta');
                if (voosConhecidosVolta.length > 0) {
                    const antesVolta = resultado.volta.length;
                    resultado.volta = mergeVoos([resultado.volta, voosConhecidosVolta]);
                    const adicionados = resultado.volta.length - antesVolta;
                    if (adicionados > 0) console.log(`📋 Catálogo ${voltaParams.origem}-${voltaParams.destino}: +${adicionados} voo(s), total ${resultado.volta.length}`);
                }
            }

            // Garante LATAM (LA) nas rotas de aeroportosLatamGarantida (MDZ, IGU...).
            // A LATAM opera esses destinos, mas os provedores externos nem sempre a
            // retornam; quando os resultados não trazem a cia, injeta voos LATAM
            // simulados (mergeVoos deduplica, então nada é duplicado se já houver LA).
            const aptoLatam = this.aeroportosLatamGarantida.has(params.origem)
                ? params.origem
                : this.aeroportosLatamGarantida.has(params.destino) ? params.destino : null;
            if (aptoLatam) {
                // JJ é o código legado da LATAM Brasil — conta como LATAM presente.
                const temLA = (lista) => lista.some(v => ['LA', 'JJ'].includes(v.companhia?.codigo));
                if (resultado.ida.length > 0 && !temLA(resultado.ida)) {
                    const laIda = this.gerarVoosSimulados({ ...params, tipo: 'ida' })
                        .filter(v => v.companhia.codigo === 'LA').slice(0, 5);
                    resultado.ida = mergeVoos([resultado.ida, laIda]);
                    console.log(`🛫 ${aptoLatam}: injetados ${laIda.length} voo(s) LATAM (ida)`);
                }
                if (voltaParams && resultado.volta.length > 0 && !temLA(resultado.volta)) {
                    const laVolta = this.gerarVoosSimulados({ ...voltaParams, tipo: 'volta' })
                        .filter(v => v.companhia.codigo === 'LA').slice(0, 5);
                    laVolta.forEach(v => v.tipo = 'volta');
                    resultado.volta = mergeVoos([resultado.volta, laVolta]);
                    console.log(`🛬 ${aptoLatam}: injetados ${laVolta.length} voo(s) LATAM (volta)`);
                }
            }

            // Busca restrita a uma companhia (ex.: VR = Cabo Verde Airlines):
            // descarta voos de outras cias. Sem voo dela nas fontes, cai nos
            // simulados da própria cia (preço estimado) para a busca não voltar vazia.
            if (params.companhia) {
                const alvo = params.companhia === 'LA' ? ['LA', 'JJ'] : [params.companhia];
                const daCia = (v) => alvo.includes(String(v?.companhia?.codigo || '').toUpperCase());
                resultado.ida = resultado.ida.filter(daCia);
                resultado.volta = resultado.volta.filter(daCia);
                if (resultado.ida.length === 0) {
                    resultado.ida = this.gerarVoosSimulados({ ...params, tipo: 'ida' });
                    resultado.meta.fonte = 'simulado';
                }
                if (voltaParams && resultado.volta.length === 0) {
                    resultado.volta = this.gerarVoosSimulados({ ...voltaParams, tipo: 'volta' });
                    resultado.volta.forEach(v => v.tipo = 'volta');
                }
                resultado.meta.companhia = params.companhia;
                console.log(`🎯 Filtro companhia ${params.companhia}: ${resultado.ida.length} ida, ${resultado.volta.length} volta`);
            }

            // Origem do preço de cada voo. Só SerpAPI/Travelpayouts/Iberia/Skyscanner
            // devolvem tarifa real em dinheiro. Airlabs e AviationStack são APIs de
            // malha aérea, sem tarifas — o preço delas vem de fórmula de distância
            // (200 + km * 0.15) e chegava a ficar 48% abaixo do real no mesmo voo.
            // Smiles devolve equivalente em milhas, não dinheiro.
            const FONTES_DINHEIRO = new Set(['google_flights', 'travelpayouts', 'iberia', 'skyscanner']);
            const FONTES_MILHAS   = new Set(['smiles']);
            const classificarPreco = (v) => {
                const f = v.fonte || 'simulado';
                if (FONTES_DINHEIRO.has(f)) return 'dinheiro';
                if (FONTES_MILHAS.has(f))   return 'milhas';
                return 'estimado';
            };

            // Havendo tarifa real na rota, descarta os voos de preço estimado para
            // não cotar valor inexistente. Sem nenhuma tarifa real (ex.: quota da
            // SerpAPI esgotada), mantém os estimados para a busca não voltar vazia.
            const priorizarPrecoReal = (lista) => {
                lista.forEach(v => { v.precoTipo = classificarPreco(v); });
                if (!lista.some(v => v.precoTipo === 'dinheiro')) return lista;
                return lista.filter(v => v.precoTipo !== 'estimado');
            };

            const antesIdaTotal = resultado.ida.length;
            const antesVoltaTotal = resultado.volta.length;
            resultado.ida   = priorizarPrecoReal(resultado.ida);
            resultado.volta = priorizarPrecoReal(resultado.volta);

            resultado.meta.precoReal = resultado.ida.some(v => v.precoTipo === 'dinheiro');
            const descartados = (antesIdaTotal - resultado.ida.length) + (antesVoltaTotal - resultado.volta.length);
            if (descartados > 0) {
                console.log(`💰 ${descartados} voo(s) de preço estimado descartado(s) — rota tem tarifa real`);
            } else if (!resultado.meta.precoReal) {
                console.log('⚠️ Nenhuma tarifa real na rota — exibindo preços estimados');
            }

            // Calcular filtros
            const todosVoos = [...resultado.ida, ...resultado.volta];
            if (todosVoos.length > 0) {
                resultado.filtros.companhias = [...new Set(todosVoos.map(v => v.companhia.codigo))];
                resultado.filtros.precoMin = Math.min(...todosVoos.map(v => v.preco.valor));
                resultado.filtros.precoMax = Math.max(...todosVoos.map(v => v.preco.valor));
                resultado.filtros.duracaoMin = Math.min(...todosVoos.map(v => v.duracao.total));
                resultado.filtros.duracaoMax = Math.max(...todosVoos.map(v => v.duracao.total));
            }

        } catch (error) {
            console.error('❌ Erro na busca de voos:', error);
            resultado.ida = this.gerarVoosSimulados(params);
            resultado.meta.fonte = 'simulado';
            if (params.dataVolta) {
                resultado.volta = this.gerarVoosSimulados({
                    ...params, origem: params.destino, destino: params.origem, dataIda: params.dataVolta, tipo: 'volta'
                });
                resultado.volta.forEach(v => v.tipo = 'volta');
            }
        }

        return resultado;
    }
}

// Exportar instância singleton
module.exports = new FlightSearchService();
