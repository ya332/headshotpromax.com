import fs from "node:fs"; import path from "node:path";
const dist=path.resolve("dist"); const file=path.join(dist,"index.html");
const guides=[["linkedin-headshot","LinkedIn headshot guide"],["ai-headshot-generator","AI headshot generator guide"],["professional-headshot-from-selfies","Professional headshots from selfies"],["corporate-headshot","Corporate headshot styles"]];
const html=`<main data-prerender="landing"><header><a href="/">HeadshotProMax</a> <nav><a href="#how">How it works</a> <a href="#styles">Styles</a> <a href="#pricing">Pricing</a> <a href="#faq">FAQ</a> <a href="/support">Support</a></nav></header>
<section><p>8 AI headshots · $20 · no studio</p><h1>Professional AI headshots without a studio.</h1>
<p>HeadshotProMax is an AI headshot generator for people who would rather be working. Upload a few selfies from home and get 8 studio-quality professional headshots for LinkedIn, corporate profiles and speaker bios.</p>
<ul><li>Ready in about 15-30 minutes</li><li>8 headshots for $20, no subscription</li><li>Corporate, LinkedIn, creative and executive styles</li><li>We do not sell your images. Selfies are deleted after generation.</li></ul>
<p><a href="#start">Create my headshots</a> <a href="#pricing">See pricing</a></p></section>
<section id="how"><h2>How the AI headshot generator works</h2><ol><li><h3>Upload selfies</h3><p>Upload 3 to 12 clear, recent selfies in good light.</p></li><li><h3>Pick your look</h3><p>Choose style, background and outfit.</p></li><li><h3>AI generates</h3><p>LoRA training learns your identity, or Face + Head tower preserves your face and generates clothes and background.</p></li><li><h3>Download</h3><p>Download 8 professional headshots from My creations.</p></li></ol></section>
<section id="styles"><h2>Headshot styles for everyone</h2><p>AI examples of fictional people. Corporate, creative, LinkedIn and executive professional headshot styles.</p>
<img src="/assets/styles/corporate.jpg" alt="AI example corporate headshot of a fictional woman in a navy suit" width="480" height="600" loading="lazy"/>
<img src="/assets/styles/linkedin.jpg" alt="AI example LinkedIn headshot of a fictional woman in a smart blazer" width="480" height="600" loading="lazy"/>
<img src="/assets/styles/executive.jpg" alt="AI example executive headshot of a fictional man in a charcoal suit" width="480" height="600" loading="lazy"/></section>
<section id="pricing"><h2>Pricing</h2><p>$20 one-time for 8 professional AI headshots. No subscription.</p></section>
<section id="faq"><h2>Frequently asked questions</h2>
<h3>How much do AI headshots cost?</h3><p>$20 one-time for 8 headshots, no subscription.</p>
<h3>Do you store or sell my selfies?</h3><p>No. We do not sell your images and selfies are deleted after generation.</p>
<h3>How long does it take?</h3><p>Usually about 15 to 30 minutes.</p></section>
<section><h2>Headshot guides</h2><ul>${guides.map(g=>`<li><a href="/guides/${g[0]}/">${g[1]}</a></li>`).join("")}</ul></section>
<footer><a href="/privacy">Privacy</a> <a href="/terms">Terms</a> <a href="/support">Support</a></footer></main>`;
let out=fs.readFileSync(file,"utf8"); out=out.replace("<!--PRERENDER-->",html); fs.writeFileSync(file,out);
console.log("prerendered landing",html.length);
