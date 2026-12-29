// Fill a PDF template from a Cloudflare Worker via the Anvil API, and respond
// with the filled PDF.
// Docs: https://www.useanvil.com/docs/api/fill-pdf
//
// Run it locally from this directory, then open http://localhost:8787:
//   npm install
//   echo "ANVIL_API_KEY=yourKey" > .dev.vars
//   npx wrangler dev
//
// To deploy it, store your API key as a secret first:
//   npx wrangler secret put ANVIL_API_KEY
//   npx wrangler deploy
//
// The client needs the nodejs_compat compatibility flag, which wrangler.toml
// turns on.

import Anvil from '@anvilco/anvil'

// A sample PDF template available to any account. See
// https://www.useanvil.com/help/tutorials/set-up-a-pdf-template
// to set up your own
const pdfTemplateID = '05xXsZko33JIO6aq5Pnr'

// One client for every request the Worker handles, so that they share its rate
// limiter
let anvilClient

export default {
  async fetch (request, env) {
    // Your API key from your Anvil organization settings
    anvilClient ??= new Anvil({ apiKey: env.ANVIL_API_KEY })

    const payload = {
      title: 'My PDF Title',
      fontSize: 10,
      textColor: '#333333',
      // IDs here match the fields configured on the PDF template
      data: {
        shortText: 'Hello from a Cloudflare Worker!',
        date: new Date().toISOString().slice(0, 10),
        name: { firstName: 'Robin', mi: 'W', lastName: 'Smith' },
        email: 'testy@example.com',
      },
    }

    const { statusCode, data, errors } =
      await anvilClient.fillPDF(pdfTemplateID, payload)

    if (statusCode !== 200) {
      return Response.json({ statusCode, errors }, { status: 502 })
    }

    // `data` is the filled PDF binary
    return new Response(data, {
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Disposition': 'inline; filename="fill-output.pdf"',
      },
    })
  },
}
