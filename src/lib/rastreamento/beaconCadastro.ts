// Cadastro do beacon Bluetooth de um veículo (tabela frota_veiculo_beacons).
// Normaliza o que foi digitado, valida o formato com as mesmas regras dos
// CHECKs do banco e acusa duplicidade: o mesmo beacon em dois veículos faria o
// app atribuir a jornada ao veículo errado.

export type TipoBeacon = "ibeacon" | "eddystone" | "mac";

export interface BeaconDigitado {
  tipo: TipoBeacon;
  uuid: string;
  major: string;
  minor: string;
  namespace_id: string;
  instance_id: string;
  mac: string;
  descricao: string;
}

export interface BeaconLinha {
  vehicle_id: string;
  tipo: TipoBeacon;
  uuid: string | null;
  major: number | null;
  minor: number | null;
  namespace_id: string | null;
  instance_id: string | null;
  mac: string | null;
  descricao: string | null;
  ativo?: boolean;
}

export const BEACON_VAZIO: BeaconDigitado = {
  tipo: "ibeacon", uuid: "", major: "", minor: "", namespace_id: "", instance_id: "", mac: "", descricao: "",
};

const RE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const hex = (v: string) => v.replace(/[^0-9a-f]/gi, "").toLowerCase();

/** UUID com ou sem hífens → minúsculo no formato 8-4-4-4-12; null se não tiver 32 hex. */
export function normalizarUuid(v: string): string | null {
  const h = hex(v);
  if (h.length !== 32) return null;
  const u = `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  return RE_UUID.test(u) ? u : null;
}

/** MAC com ou sem separadores → AA:BB:CC:DD:EE:FF; null se não tiver 12 hex. */
export function normalizarMac(v: string): string | null {
  const h = hex(v);
  return h.length === 12 ? h.toUpperCase().match(/.{2}/g)!.join(":") : null;
}

function inteiro16(v: string, nome: string): { n?: number; erro?: string } {
  const t = v.trim();
  if (t === "") return { erro: `Informe o ${nome}: beacons de fábrica vêm com o mesmo UUID, e é o major/minor que separa um veículo do outro.` };
  if (!/^\d+$/.test(t) || Number(t) > 65535) return { erro: `${nome[0].toUpperCase()}${nome.slice(1)} deve ser um número de 0 a 65535.` };
  return { n: Number(t) };
}

/** Converte o formulário na linha da tabela, ou devolve o primeiro erro de formato. */
export function montarBeacon(vehicleId: string, d: BeaconDigitado): { linha?: BeaconLinha; erro?: string } {
  const base = {
    vehicle_id: vehicleId, tipo: d.tipo, uuid: null, major: null, minor: null,
    namespace_id: null, instance_id: null, mac: null, descricao: d.descricao.trim() || null, ativo: true,
  } as BeaconLinha;
  const macOpcional = d.mac.trim() ? normalizarMac(d.mac) : null;
  if (d.mac.trim() && !macOpcional) return { erro: "MAC inválido: use 12 dígitos hexadecimais, ex.: AA:BB:CC:DD:EE:FF." };

  if (d.tipo === "ibeacon") {
    const uuid = normalizarUuid(d.uuid);
    if (!uuid) return { erro: "UUID inválido: use 32 dígitos hexadecimais, ex.: fda50693-a4e2-4fb1-afcf-c6eb07647825." };
    const major = inteiro16(d.major, "major");
    if (major.erro) return { erro: major.erro };
    const minor = inteiro16(d.minor, "minor");
    if (minor.erro) return { erro: minor.erro };
    return { linha: { ...base, uuid, major: major.n!, minor: minor.n!, mac: macOpcional } };
  }
  if (d.tipo === "eddystone") {
    const ns = hex(d.namespace_id);
    const inst = hex(d.instance_id);
    if (ns.length !== 20) return { erro: "Namespace inválido: use 20 dígitos hexadecimais." };
    if (inst.length !== 12) return { erro: "Instância inválida: use 12 dígitos hexadecimais." };
    return { linha: { ...base, namespace_id: ns, instance_id: inst } };
  }
  if (!macOpcional) return { erro: "Informe o MAC do beacon, ex.: AA:BB:CC:DD:EE:FF." };
  return { linha: { ...base, mac: macOpcional } };
}

/** Outro veículo que já usa o mesmo beacon (mesmo iBeacon, mesmo Eddystone ou mesmo MAC). */
export function beaconDuplicado(linha: BeaconLinha, existentes: BeaconLinha[]): BeaconLinha | null {
  const igual = (a: string | null, b: string | null) => a != null && b != null && a.toLowerCase() === b.toLowerCase();
  for (const b of existentes) {
    if (b.vehicle_id === linha.vehicle_id) continue;
    if (linha.tipo === "ibeacon" && b.tipo === "ibeacon"
      && igual(b.uuid, linha.uuid) && b.major === linha.major && b.minor === linha.minor) return b;
    if (linha.tipo === "eddystone" && b.tipo === "eddystone"
      && igual(b.namespace_id, linha.namespace_id) && igual(b.instance_id, linha.instance_id)) return b;
    if (igual(b.mac, linha.mac)) return b;
  }
  return null;
}

/** Linha da tabela → campos do formulário (para editar). */
export function beaconParaDigitado(b: BeaconLinha): BeaconDigitado {
  return {
    tipo: b.tipo, uuid: b.uuid ?? "", major: b.major?.toString() ?? "", minor: b.minor?.toString() ?? "",
    namespace_id: b.namespace_id ?? "", instance_id: b.instance_id ?? "", mac: b.mac ?? "", descricao: b.descricao ?? "",
  };
}

export function identificacaoBeacon(b: BeaconLinha) {
  if (b.tipo === "ibeacon") return `${b.uuid}${b.major != null ? ` · ${b.major}` : ""}${b.minor != null ? `/${b.minor}` : ""}${b.mac ? ` · ${b.mac}` : ""}`;
  if (b.tipo === "eddystone") return `${b.namespace_id} · ${b.instance_id}`;
  return b.mac ?? "";
}
