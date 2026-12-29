import Image from "next/image";

// Puerta a Meiku (empresa relacionada de software) para quienes ya compran talonarios aquí.
// Todo el detalle vive en meiku.cl/talonario-digital: no repetirlo en este sitio.
const MEIKU = "https://meiku.cl/talonario-digital?utm_source=impresoracolor&utm_medium=web&utm_campaign=talonarios";
const PAPEL = `https://wa.me/56998441157?text=${encodeURIComponent("Hola, quiero cotizar talonarios autocopiativos.")}`;

const PUNTOS = [
  "Se llena tocando opciones y el cliente firma con el dedo.",
  "Llega a la oficina con las horas o los kilómetros sumados.",
  "Se arma con la misma hoja que hoy imprimes con nosotros.",
];

export default function TalonarioDigital() {
  return (
    <section id="talonario-digital" className="bg-white py-20 px-4 scroll-mt-28">
      <div className="max-w-5xl mx-auto grid md:grid-cols-[3fr_2fr] gap-10 md:gap-14 items-center">
        <div>
          <h2 className="text-3xl sm:text-4xl font-black text-[#2D3E9F] leading-tight text-balance mb-4">
            ¿Alguien pasa tus talonarios al computador?
          </h2>
          <p className="text-gray-600 text-lg leading-relaxed mb-6 text-pretty">
            Reports de maquinaria, órdenes de trabajo, bitácoras de viaje: la misma hoja puede llenarse en el celular.
          </p>
          <ul className="space-y-3 mb-8">
            {PUNTOS.map((t) => (
              <li key={t} className="flex items-start gap-3 text-gray-700 leading-relaxed">
                <span className="mt-2.5 w-1.5 h-1.5 bg-[#D11A80] rounded-full shrink-0" aria-hidden="true" />
                {t}
              </li>
            ))}
          </ul>
          <div className="flex flex-col sm:flex-row gap-3">
            <a href={MEIKU} target="_blank" rel="noopener" className="inline-flex items-center justify-center bg-[#2D3E9F] hover:bg-[#1f2c73] text-white font-bold px-7 py-4 rounded-full transition-colors">
              Ver cómo funciona
            </a>
            <a href={PAPEL} target="_blank" rel="noopener noreferrer" className="inline-flex items-center justify-center border border-[#2D3E9F]/25 text-[#2D3E9F] hover:bg-[#2D3E9F]/5 font-medium px-6 py-4 rounded-full transition-colors">
              Prefiero papel: cotizar talonarios
            </a>
          </div>
          <p className="text-gray-500 text-sm leading-relaxed mt-5 max-w-lg">
            Lo hace Meiku, nuestra empresa relacionada de software. Es control interno: no reemplaza la guía de despacho ni la factura.
          </p>
        </div>
        <figure className="mx-auto w-full max-w-[250px]">
          <div className="rounded-[2rem] border-[7px] border-[#1b2430] overflow-hidden shadow-xl">
            <Image src="/images/talonario-celular.webp" alt="Report de maquinaria llenándose en un celular, con el horómetro y 8,5 horas sumadas" width={716} height={1716} className="w-full h-[430px] object-cover object-top" sizes="250px" />
          </div>
          <figcaption className="text-center text-xs text-gray-500 mt-3">Muestra con datos inventados</figcaption>
        </figure>
      </div>
    </section>
  );
}
