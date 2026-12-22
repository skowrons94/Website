import { countingExercise, deadTimeExercise, dopplerExercise, LAB, peelleExercise, resonanceExercise } from "@/lib/exercises-lab"
import type { Lang } from "@/lib/i18n"

/*
 * The laboratory half of /learn/exercises: from counts to a cross section and
 * its uncertainty. Written by Jakub Skowronski as drills and adapted here;
 * every number in a solution comes from lib/exercises-lab.ts.
 */

type Fmt = { f: (x: number, d: number) => string; n: (x: number) => string; e: (x: number, d?: number) => string }

export function labExercises(lang: Lang, { f, n, e }: Fmt, to: (p: string) => string) {
  const r = resonanceExercise()
  const c = countingExercise()
  const d = deadTimeExercise()
  const g = dopplerExercise()
  const p = peelleExercise()
  const low = (1 - r.measured_eV / LAB.resonance.omegaGamma_eV) * 100
  const it = lang === "it"
  const minutes = c.underground.discovery * 24

  if (it)
    return [
      {
        id: "resonance",
        title: "Dai conteggi all'intensità di una risonanza",
        needs: "una calcolatrice.",
        problem: String.raw`La ¹⁴N(p,γ)¹⁵O ha una risonanza stretta a $E_R = 259$ keV nel centro di massa, con intensità $\omega\gamma = 12{,}9$ meV (Imbriani et al. 2005), usata spesso per controllare un apparato. Un fascio di protoni da 100 µA colpisce per un'ora un bersaglio di azoto spesso. Prendi, come numeri tondi, un potere frenante efficace $\varepsilon = 2{,}0 \times 10^{-14}$ eV cm² per nucleo di ¹⁴N (nel laboratorio) e un'efficienza totale del 2%.

1. A quale energia del fascio si trova la risonanza?
2. La resa di un bersaglio spesso, cioè le reazioni per protone incidente, è $Y = \dfrac{\lambda_R^2}{2}\,\dfrac{m_p + m_t}{m_t}\,\dfrac{\omega\gamma}{\varepsilon}$, dove $\lambda_R^2 = \dfrac{h^2}{2\mu E_R}$. Quanto vale?
3. Quanti conteggi ti aspetti nel picco?
4. Ne trovi $4{,}0 \times 10^5$. Quale $\omega\gamma$ ricavi? Che cosa controlleresti prima di dire che il valore pubblicato è sbagliato?`,
        solution: String.raw`1. $E_p = E_R\,(m_p + m_t)/m_t$ = **${f(r.Elab_keV, 0)} keV**.
2. $\lambda_R^2$ = ${e(r.lambda2, 2)} cm², quindi $Y$ = **${e(r.yieldPerProton, 2)}** reazioni per protone: una ogni cento miliardi di protoni circa.
3. In un'ora arrivano ${e(r.protons, 2)} protoni. I conteggi attesi sono $Y \times N_p \times 0{,}02$ = **${e(r.expected, 1)}**.
4. La resa misurata è ${e(r.measuredYield, 2)}, e $\omega\gamma$ = **${f(r.measured_eV * 1000, 1)} meV**, il ${f(low, 0)}% in meno. Prima di dubitare della risonanza si dubita del resto: la composizione del bersaglio (se il fascio ha espulso azoto, $\varepsilon$ per nucleo di ¹⁴N è cresciuto e la resa è scesa), la misura della carica, l'efficienza e le sue correzioni di somma. Per questo le intensità si misurano spesso in rapporto a una risonanza nota sullo stesso bersaglio: carica ed efficienza in gran parte si cancellano.`,
      },
      {
        id: "counting-time",
        title: "Quanto tempo di fascio serve?",
        needs: "il risultato dell'esercizio 2.",
        problem: String.raw`Nell'esercizio 2 il rivelatore a somma vede circa ${f(c.s, 0)} eventi al giorno a 70 keV. Supponi che nella finestra del picco cadano 2 conteggi di fondo al giorno sotto terra e 2000 in superficie (numeri ipotetici, scelti per il confronto).

1. In un tempo $t$ il segnale vale $s\,t$ e le fluttuazioni di un fondo noto $\sqrt{b\,t}$. Dopo quanto tempo il segnale supera il fondo di 5 deviazioni standard, nei due casi?
2. Ora vuoi la sezione d'urto con un'incertezza statistica del 10%, misurando il fondo per un tempo uguale a quello del segnale. Quanto serve?
3. Perché il risultato del punto 1 sotto terra non va preso alla lettera?`,
        solution: String.raw`1. Da $s\,t = 5\sqrt{b\,t}$ si ha $t = 25\,b/s^2$: **${f(minutes, 0)} ore circa** sotto terra, **${f(c.surface.discovery, 0)} giorni** in superficie. Il tempo cresce in proporzione al fondo.
2. Il segnale netto è la differenza di due misure, con varianza $(s+b)\,t + b\,t$. Chiedere un'incertezza relativa del 10% dà $t = \dfrac{s + 2b}{(0{,}1\,s)^2}$: **${f(c.underground.precision, 1)} giorni** sotto terra, **${f(c.surface.precision, 0)} giorni** in superficie, più altrettanto per il fondo.
3. In poche ore ci si aspettano meno di qualche decina di eventi in tutto, e il fondo atteso è inferiore a uno: la gaussiana non vale più e si usa la distribuzione di Poisson. Inoltre con così pochi eventi un solo conteggio spurio cambia la conclusione. La risposta giusta è «meno di un giorno», non un numero di ore.`,
      },
      {
        id: "dead-time",
        title: "Il tempo morto con due sorgenti",
        needs: "una calcolatrice.",
        problem: String.raw`Dopo ogni impulso un contatore resta cieco per un tempo $\tau$. Se misura una frequenza $m$, quella vera è $n = \dfrac{m}{1 - m\tau}$ (modello non paralizzabile). Per trovare $\tau$ conti la sorgente 1 da sola (1500 s⁻¹), la sorgente 2 da sola (2000 s⁻¹) e le due insieme (3000 s⁻¹). Il fondo è trascurabile.

1. Quale condizione lega le tre frequenze vere? Ricava $\tau$.
2. Verifica il risultato calcolando le frequenze vere.
3. Si trova spesso la formula approssimata $\tau \simeq \dfrac{m_1 + m_2 - m_{12}}{2 m_1 m_2}$. Di quanto sbaglia qui?
4. Quale frazione degli eventi perdi con le due sorgenti insieme?`,
        solution: String.raw`1. Le frequenze vere si sommano, $n_1 + n_2 = n_{12}$. Sostituendo $n = m/(1-m\tau)$ si ottiene un'equazione di secondo grado, con soluzione $\tau = \dfrac{1}{m_{12}}\left[1 - \sqrt{1 - \dfrac{m_{12}(m_1 + m_2 - m_{12})}{m_1 m_2}}\,\right]$ = **${f(d.tau * 1e6, 1)} µs**.
2. $n_1$ = ${n(d.n1)} s⁻¹, $n_2$ = ${n(d.n2)} s⁻¹, e la somma coincide con $n_{12}$ = ${n(d.n12)} s⁻¹.
3. Dà ${f(d.approx * 1e6, 1)} µs, il ${f((1 - d.approx / d.tau) * 100, 0)}% in meno: vale solo quando $m\tau \ll 1$.
4. $m_{12}\,\tau$ = **${f(d.lost * 100, 0)}%**. In una misura di sezione d'urto questa correzione moltiplica direttamente il risultato. I sistemi di acquisizione digitali la misurano durante il run, per esempio con un impulsatore di frequenza nota; per come si presenta a chi è di turno, guarda [WebDAQ](${to("/software/webdaq")}).`,
      },
      {
        id: "doppler",
        title: "Perché un rivelatore a tracciamento vede righe più strette",
        needs: "una calcolatrice.",
        problem: String.raw`Un nucleo che si muove con $\beta = v/c = 0{,}10$ emette un raggio γ da 1 MeV, rivelato a 90° rispetto al moto. L'energia misurata è $E = E_0\,\dfrac{\sqrt{1-\beta^2}}{1 - \beta\cos\theta}$.

1. Quale energia misuri?
2. L'angolo si conosce solo entro l'apertura del rivelatore. Di quanto si allarga la riga con un cristallo che copre 8°?
3. AGATA ricostruisce il punto della prima interazione. Se è noto entro 5 mm a 23,5 cm dal bersaglio, quanto diventa l'allargamento?
4. Confronta con la risoluzione intrinseca del germanio, circa 2 keV a 1 MeV.`,
        solution: String.raw`1. A 90° resta solo la dilatazione dei tempi: $E = E_0\sqrt{1-\beta^2}$ = **${f(g.energy, 0)} keV**.
2. A 90° $dE/d\theta = -E\beta$ (con $\theta$ in radianti), quindi $\Delta E \approx E\,\beta\,\Delta\theta$ = **${f(g.wide, 0)} keV** per 8°.
3. 5 mm a 23,5 cm sono ${f(g.tracked_deg, 1)}°: $\Delta E$ ≈ **${f(g.narrow, 1)} keV**.
4. Con il cristallo intero la riga è larga molte volte la risoluzione del germanio, che va sprecata; con il tracciamento i due contributi sono simili. La stessa dipendenza dell'energia dall'angolo diventa uno strumento: se il nucleo rallenta prima di emettere, lo spostamento Doppler misura per quanto tempo è vissuto. È il metodo usato per il [¹⁵O con AGATA](${to("/research#agata")}).`,
      },
      {
        id: "normalization",
        title: "Due misure, una normalizzazione in comune",
        needs: "carta e penna.",
        problem: String.raw`Due misure della stessa sezione d'urto danno 2,0 e 1,6 (unità arbitrarie). Ognuna ha un'incertezza statistica del 5%, e tutte e due hanno in comune un'incertezza del 15% sulla normalizzazione, perché usano la stessa calibrazione.

1. Costruisci la matrice di covarianza dai valori misurati: $V_{11} = (0{,}05 \cdot 2{,}0)^2 + (0{,}15 \cdot 2{,}0)^2$, e così via, con $V_{12} = 0{,}15^2 \cdot 2{,}0 \cdot 1{,}6$.
2. Calcola la media ai minimi quadrati, con pesi $w_1 = \dfrac{V_{22} - V_{12}}{V_{11} + V_{22} - 2V_{12}}$ e $w_2 = 1 - w_1$. Che cosa ha di strano?
3. Da dove viene il problema, e come si evita?`,
        solution: String.raw`1. $V_{11}$ = ${f(p.vaa, 3)}, $V_{22}$ = ${f(p.vbb, 3)}, $V_{12}$ = ${f(p.vab, 3)}.
2. $w_1$ = ${f(p.wa, 1).replace("-", "−")} e $w_2$ = ${f(p.wb, 1)}: la media è **${f(p.wrong, 2)}**, più bassa di *tutte e due* le misure. È il paradosso di Peelle.
3. L'incertezza di normalizzazione è una percentuale del valore *vero*, uguale per le due misure; calcolandola su ciascun valore misurato si dà un errore più piccolo a chi ha misurato meno, e il fit è attirato verso il basso. Il rimedio è lasciare la normalizzazione come parametro: un fattore comune sul modello, 1 ± 0,15, e nella matrice solo gli errori statistici. Si ottiene **${f(p.best, 2)} ± ${f(p.bestStat, 2)} (stat.) ± ${f(p.bestNorm, 2)} (norm.)**, tra i due valori. Per la stessa ragione in un [fit R-matrix](${to("/evaluations")}) ogni serie di dati ha una propria normalizzazione, con la sua incertezza.`,
      },
    ]

  return [
    {
      id: "resonance",
      title: "From counts to the strength of a resonance",
      needs: "a calculator.",
      problem: String.raw`¹⁴N(p,γ)¹⁵O has a narrow resonance at $E_R = 259$ keV in the centre of mass, with strength $\omega\gamma = 12.9$ meV (Imbriani et al. 2005), often used to check a set-up. A 100 µA proton beam hits a thick nitrogen target for one hour. Take, as round numbers, an effective stopping power $\varepsilon = 2.0 \times 10^{-14}$ eV cm² per ¹⁴N nucleus (in the laboratory) and a total efficiency of 2%.

1. At which beam energy is the resonance?
2. The yield of a thick target, that is the reactions per incident proton, is $Y = \dfrac{\lambda_R^2}{2}\,\dfrac{m_p + m_t}{m_t}\,\dfrac{\omega\gamma}{\varepsilon}$, where $\lambda_R^2 = \dfrac{h^2}{2\mu E_R}$. What is it?
3. How many counts do you expect in the peak?
4. You find $4.0 \times 10^5$. Which $\omega\gamma$ do you get? What would you check before calling the published value wrong?`,
      solution: String.raw`1. $E_p = E_R\,(m_p + m_t)/m_t$ = **${f(r.Elab_keV, 0)} keV**.
2. $\lambda_R^2$ = ${e(r.lambda2, 2)} cm², so $Y$ = **${e(r.yieldPerProton, 2)}** reactions per proton: about one for every hundred billion protons.
3. In one hour ${e(r.protons, 2)} protons arrive. The expected counts are $Y \times N_p \times 0.02$ = **${e(r.expected, 1)}**.
4. The measured yield is ${e(r.measuredYield, 2)}, and $\omega\gamma$ = **${f(r.measured_eV * 1000, 1)} meV**, ${f(low, 0)}% lower. Before doubting the resonance, doubt the rest: the composition of the target (if the beam has driven nitrogen out, $\varepsilon$ per ¹⁴N nucleus has grown and the yield has dropped), the charge measurement, the efficiency and its summing corrections. This is why strengths are often measured relative to a known resonance on the same target: charge and efficiency largely cancel.`,
    },
    {
      id: "counting-time",
      title: "How much beam time do you need?",
      needs: "the result of exercise 2.",
      problem: String.raw`In exercise 2 the summing crystal sees about ${f(c.s, 0)} events a day at 70 keV. Suppose that 2 background counts a day fall in the window of the peak underground, and 2000 at the surface (made-up numbers, chosen for the comparison).

1. In a time $t$ the signal is $s\,t$ and the fluctuations of a known background are $\sqrt{b\,t}$. After how long does the signal stand 5 standard deviations above the background, in the two cases?
2. Now you want the cross section with a statistical uncertainty of 10%, measuring the background for as long as the signal. How long does it take?
3. Why should the underground answer to question 1 not be taken literally?`,
      solution: String.raw`1. From $s\,t = 5\sqrt{b\,t}$ follows $t = 25\,b/s^2$: **about ${f(minutes, 0)} hours** underground, **${f(c.surface.discovery, 0)} days** at the surface. The time grows in proportion to the background.
2. The net signal is the difference of two measurements, with variance $(s+b)\,t + b\,t$. Asking for a relative uncertainty of 10% gives $t = \dfrac{s + 2b}{(0.1\,s)^2}$: **${f(c.underground.precision, 1)} days** underground, **${f(c.surface.precision, 0)} days** at the surface, and as long again for the background.
3. In a few hours you expect a handful of events in all, and less than one from the background: the Gaussian no longer holds and the Poisson distribution takes its place. With so few events, a single spurious count also changes the conclusion. The right answer is “less than a day”, not a number of hours.`,
    },
    {
      id: "dead-time",
      title: "Dead time from two sources",
      needs: "a calculator.",
      problem: String.raw`After every pulse a counter is blind for a time $\tau$. If it records a rate $m$, the true one is $n = \dfrac{m}{1 - m\tau}$ (the non-paralysable model). To find $\tau$ you count source 1 alone (1500 s⁻¹), source 2 alone (2000 s⁻¹) and the two together (3000 s⁻¹). The background is negligible.

1. Which condition links the three true rates? Find $\tau$.
2. Check the result by computing the true rates.
3. The approximate formula $\tau \simeq \dfrac{m_1 + m_2 - m_{12}}{2 m_1 m_2}$ is often quoted. How wrong is it here?
4. What fraction of the events do you lose with the two sources together?`,
      solution: String.raw`1. True rates add up, $n_1 + n_2 = n_{12}$. Putting in $n = m/(1-m\tau)$ gives a quadratic equation, solved by $\tau = \dfrac{1}{m_{12}}\left[1 - \sqrt{1 - \dfrac{m_{12}(m_1 + m_2 - m_{12})}{m_1 m_2}}\,\right]$ = **${f(d.tau * 1e6, 1)} µs**.
2. $n_1$ = ${n(d.n1)} s⁻¹, $n_2$ = ${n(d.n2)} s⁻¹, and their sum equals $n_{12}$ = ${n(d.n12)} s⁻¹.
3. It gives ${f(d.approx * 1e6, 1)} µs, ${f((1 - d.approx / d.tau) * 100, 0)}% less: it holds only when $m\tau \ll 1$.
4. $m_{12}\,\tau$ = **${f(d.lost * 100, 0)}%**. In a cross-section measurement this correction multiplies the result directly. Digital acquisition systems measure it during the run, for example with a pulser of known rate; to see what the person on shift looks at, open [WebDAQ](${to("/software/webdaq")}).`,
    },
    {
      id: "doppler",
      title: "Why a tracking array sees narrower lines",
      needs: "a calculator.",
      problem: String.raw`A nucleus moving at $\beta = v/c = 0.10$ emits a 1 MeV γ ray, detected at 90° to its motion. The measured energy is $E = E_0\,\dfrac{\sqrt{1-\beta^2}}{1 - \beta\cos\theta}$.

1. Which energy do you measure?
2. The angle is known only to within the opening of the detector. How much does the line broaden with a crystal that covers 8°?
3. AGATA reconstructs the point of the first interaction. If it is known to 5 mm at 23.5 cm from the target, what does the broadening become?
4. Compare with the intrinsic resolution of germanium, about 2 keV at 1 MeV.`,
      solution: String.raw`1. At 90° only time dilation is left: $E = E_0\sqrt{1-\beta^2}$ = **${f(g.energy, 0)} keV**.
2. At 90° $dE/d\theta = -E\beta$ (with $\theta$ in radians), so $\Delta E \approx E\,\beta\,\Delta\theta$ = **${f(g.wide, 0)} keV** for 8°.
3. 5 mm at 23.5 cm is ${f(g.tracked_deg, 1)}°: $\Delta E$ ≈ **${f(g.narrow, 1)} keV**.
4. With the whole crystal the line is many times wider than germanium's resolution, which is wasted; with tracking the two contributions are similar. The same dependence of energy on angle becomes a tool: if the nucleus slows down before it emits, the Doppler shift measures how long it lived. This is the method used for [¹⁵O with AGATA](${to("/research#agata")}).`,
    },
    {
      id: "normalization",
      title: "Two measurements, one shared normalization",
      needs: "pen and paper.",
      problem: String.raw`Two measurements of the same cross section give 2.0 and 1.6 (arbitrary units). Each has a statistical uncertainty of 5%, and both share a 15% uncertainty on the normalization, because they use the same calibration.

1. Build the covariance matrix from the measured values: $V_{11} = (0.05 \cdot 2.0)^2 + (0.15 \cdot 2.0)^2$, and so on, with $V_{12} = 0.15^2 \cdot 2.0 \cdot 1.6$.
2. Compute the least-squares average, with weights $w_1 = \dfrac{V_{22} - V_{12}}{V_{11} + V_{22} - 2V_{12}}$ and $w_2 = 1 - w_1$. What is odd about it?
3. Where does the problem come from, and how do you avoid it?`,
      solution: String.raw`1. $V_{11}$ = ${f(p.vaa, 3)}, $V_{22}$ = ${f(p.vbb, 3)}, $V_{12}$ = ${f(p.vab, 3)}.
2. $w_1$ = ${f(p.wa, 1).replace("-", "−")} and $w_2$ = ${f(p.wb, 1)}: the average is **${f(p.wrong, 2)}**, below *both* measurements. This is Peelle's pertinent puzzle.
3. The normalization uncertainty is a percentage of the *true* value, the same for both; computed on each measured value, it gives a smaller error to whoever measured less, and the fit is pulled down. The cure is to keep the normalization as a parameter: a common factor on the model, 1 ± 0.15, with only the statistical errors in the matrix. The result is **${f(p.best, 2)} ± ${f(p.bestStat, 2)} (stat.) ± ${f(p.bestNorm, 2)} (norm.)**, between the two values. For the same reason, in an [R-matrix fit](${to("/evaluations")}) every data set has a normalization of its own, with its uncertainty.`,
    },
  ]
}

export const labSources = (lang: Lang) => [
  {
    text: `G. Imbriani et al. (LUNA), Eur. Phys. J. A 25, 455 (2005): ${lang === "it" ? "l'intensità della risonanza a 259 keV della" : "the strength of the 259 keV resonance of"} ¹⁴N(p,γ)¹⁵O`,
    href: "https://doi.org/10.1140/epja/i2005-10138-7",
  },
  {
    text: `S. Akkoyun et al., Nucl. Instrum. Methods Phys. Res. A 668, 26 (2012): AGATA`,
    href: "https://doi.org/10.1016/j.nima.2011.11.081",
  },
  {
    text: `G. D'Agostini, Nucl. Instrum. Methods Phys. Res. A 346, 306 (1994): ${lang === "it" ? "la distorsione dei fit con una normalizzazione in comune" : "the bias of fits with a shared normalization"}`,
    href: "https://doi.org/10.1016/0168-9002(94)90719-6",
  },
]
