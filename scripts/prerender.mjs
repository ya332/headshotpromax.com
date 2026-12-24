import fs from "node:fs"; import path from "node:path";
const dist=path.resolve("dist"); const file=path.join(dist,"index.html");
const guides=[["linkedin-headshot","LinkedIn headshot guide"],["ai-headshot-generator","AI headshot generator guide"],["professional-headshot-from-selfies","Professional headshots from selfies"],["corporate-headshot","Corporate headshot styles"]];
const html=`<main data-prerender="landing"><header><a class="prerender-logo" href="/">HeadshotProMax</a> <nav><a href="#how">How it works</a> <a href="#styles">Styles</a> <a href="#pricing">Pricing</a> <a href="#faq">FAQ</a> <a href="/support">Support</a></nav></header>
<section><p>8 AI headshots · $20 · no studio</p><h1>Professional AI headshots without a studio.</h1>
<p>HeadshotProMax is an AI headshot generator for people who would rather be working. Upload a few selfies from home and get 8 studio-quality professional headshots for LinkedIn, corporate profiles and speaker bios.</p>
<ul><li>Ready in about 15-30 minutes</li><li>8 headshots for $20, no subscription</li><li>Corporate, LinkedIn, creative and executive styles</li><li>We do not sell your images. Selfies are deleted after generation.</li></ul>
<p><a class="prerender-cta" href="#start">Create my headshots</a> <a class="prerender-cta secondary" href="#pricing">See pricing</a></p></section>
<section id="how"><h2>How the AI headshot generator works</h2><ol><li><h3>Upload selfies</h3><p>Upload 6 to 12 clear, recent selfies in good light.</p></li><li><h3>Pick your look</h3><p>Choose style, background and outfit.</p></li><li><h3>AI generates</h3><p>LoRA training learns your identity, or Face + Head tower preserves your face and generates clothes and background.</p></li><li><h3>Download</h3><p>Download 8 professional headshots from My creations.</p></li></ol></section>
<section id="styles"><h2>Headshot styles for everyone</h2><p>AI examples of fictional people. Corporate, creative, LinkedIn and executive professional headshot styles.</p>
<img src="/assets/styles/corporate.jpg?v=2" alt="AI example corporate headshot of a fictional woman in a navy suit" width="480" height="600" loading="lazy"/>
<img src="/assets/styles/linkedin.jpg?v=2" alt="AI example LinkedIn headshot of a fictional woman in a smart blazer" width="480" height="600" loading="lazy"/>
<img src="/assets/styles/executive.jpg?v=2" alt="AI example executive headshot of a fictional man in a charcoal suit" width="480" height="600" loading="lazy"/></section>
<section id="pricing"><h2>Pricing</h2><p>$20 one-time for 8 professional AI headshots, first preview free. No subscription.</p><h3>Studio shoot vs HeadshotProMax</h3><table><thead><tr><th></th><th>Professional studio</th><th>HeadshotProMax</th></tr></thead><tbody><tr><th>Cost</th><td>$275 typical studio session*</td><td>$20 one-time, first preview free</td></tr><tr><th>Time and effort</th><td>Book ahead, travel there, 30-60 minute session, then wait for retouching</td><td>Upload selfies from home, ready in about 15-30 minutes</td></tr><tr><th>Photos</th><td>A few retouched finals</td><td>8 headshots in your chosen style</td></tr></tbody></table><p>*$275 is a typical individual studio session, within the usual US range of $216-$427 (Thumbtack, 2026); prices vary by city and photographer. A studio gives real photos with a photographer directing you; AI is faster and cheaper, but likeness can vary.</p></section>
<section id="faq"><h2>Frequently asked questions</h2>
<h3>How much do AI headshots cost?</h3><p>$20 one-time for 8 headshots, no subscription.</p>
<h3>Do you store or sell my selfies?</h3><p>No. We do not sell your images and selfies are deleted after generation.</p>
<h3>How long does it take?</h3><p>Usually about 15 to 30 minutes.</p></section>
<section><h2>Headshot guides</h2><ul>${guides.map(g=>`<li><a href="/guides/${g[0]}/">${g[1]}</a></li>`).join("")}</ul></section>
<footer><a href="/privacy">Privacy</a> <a href="/terms">Terms</a> <a href="/support">Support</a></footer></main>`;
let out=fs.readFileSync(file,"utf8"); out=out.replace("<!--PRERENDER-->",html);
const css=(out.match(/href="(\/assets\/[^"]+\.css)"/)||[])[1];
if(css&&!out.includes('rel="preload" as="style"')) out=out.replace("</head>",`<link rel="preload" as="style" href="${css}"/></head>`);
fs.writeFileSync(file,out);
console.log("prerendered landing",html.length);
