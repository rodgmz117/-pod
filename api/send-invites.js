import { createClient } from '@supabase/supabase-js'
import { Resend } from 'resend'

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_KEY,
  { auth: { persistSession: false } },
)
const resend = new Resend(process.env.RESEND_API_KEY)

const FROM_EMAIL    = 'Rod & Paean <noreply@rodandpae.com>'
const SITE_URL      = process.env.SITE_URL || 'https://www.rodandpae.com'
const CONTACT_EMAIL = 'paean@sohappitogether.com'

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' })
  if (req.headers['x-admin-password'] !== process.env.ADMIN_PASSWORD) {
    return res.status(401).json({ error: 'Unauthorized' })
  }

  const { recipients, testEmail, sampleGuest, subject, body } = req.body
  if (!subject?.trim() || !body?.trim()) {
    return res.status(400).json({ error: 'Subject and body are required.' })
  }

  const { data: config } = await supabase.from('wedding_config').select('rsvp_deadline').eq('id', 1).single()
  const deadlineText = formatDeadline(config?.rsvp_deadline)

  const isTest = recipients === 'test'
  if (isTest && !testEmail?.trim()) {
    return res.status(400).json({ error: 'Test email address is required.' })
  }

  const SELECT_FIELDS = 'id, primary_guest_name, email, rsvp_status, primary_meal_choice, party_members'

  let toSend = []
  if (isTest) {
    toSend = [{
      id: null,
      primary_guest_name: 'Guest',
      rsvp_status: 'attending',
      primary_meal_choice: 'beef',
      party_members: [{ name: 'Guest Two', attending: true, meal_choice: 'fish' }],
      ...sampleGuest,
      email: testEmail.trim(),
    }]
  } else if (Array.isArray(recipients)) {
    // Specific emails selected from admin checkboxes
    const { data } = await supabase
      .from('guests')
      .select(SELECT_FIELDS)
      .in('email', recipients)
    toSend = data || []
  } else {
    // Bulk modes: 'pending' or 'all'
    let query = supabase.from('guests').select(SELECT_FIELDS).not('email', 'is', null).neq('email', '')
    if (recipients === 'pending') query = query.eq('rsvp_status', 'pending')
    const { data, error } = await query
    if (error) return res.status(500).json({ error: 'Could not fetch guests.' })
    toSend = data || []
  }

  let sent = 0, failed = 0
  const errors = []
  const sentIds = []

  const payloads = toSend.filter(g => g.email).map(guest => {
    const email = guest.email.trim()
    const firstName = guest.primary_guest_name?.split(' ')[0] || 'Guest'
    const isConfirmed = guest.rsvp_status === 'attending'
    const rsvpUrl   = `${SITE_URL}/#rsvp?name=${encodeURIComponent(guest.primary_guest_name)}`

    const attendingPartners = (guest.party_members || []).filter(m => m.attending && m.name?.trim())
    const partnerFirstNames = attendingPartners.map(m => m.name.trim().split(' ')[0])

    const meals = [
      guest.primary_meal_choice ? { name: firstName, meal: guest.primary_meal_choice } : null,
      ...attendingPartners.map(m => m.meal_choice ? { name: m.name.trim().split(' ')[0], meal: m.meal_choice } : null),
    ].filter(Boolean)

    return {
      guest,
      email: {
        from: FROM_EMAIL,
        to:   email,
        replyTo: CONTACT_EMAIL,
        subject,
        html: buildHtml({ firstName, partnerFirstNames, body, rsvpUrl, deadlineText, isConfirmed, meals }),
      },
    }
  })

  // Resend's batch endpoint accepts up to 100 personalized emails in a single
  // request, which avoids the per-email rate limit a sequential loop would
  // hit on a large guest list (and the individual results it rejects never
  // show up in Resend's own email log, making failures look mysterious).
  const BATCH_SIZE = 100
  for (let i = 0; i < payloads.length; i += BATCH_SIZE) {
    const chunk = payloads.slice(i, i + BATCH_SIZE)
    const { data, error } = await resend.batch.send(
      chunk.map(c => c.email),
      { batchValidation: 'permissive' },
    )

    if (error) {
      chunk.forEach(c => errors.push(`${c.guest.primary_guest_name}: ${error.message}`))
      failed += chunk.length
      continue
    }

    const failedByIndex = new Map((data?.errors || []).map(e => [e.index, e.message]))
    chunk.forEach((c, idx) => {
      const failMessage = failedByIndex.get(idx)
      if (failMessage) { errors.push(`${c.guest.primary_guest_name}: ${failMessage}`); failed++ }
      else { if (c.guest.id) sentIds.push(c.guest.id); sent++ }
    })
  }

  if (sentIds.length > 0) {
    await supabase
      .from('guests')
      .update({ email_sent: true, email_sent_at: new Date().toISOString() })
      .in('id', sentIds)
  }

  return res.status(200).json({ sent, failed, errors })
}

function capitalize(s) {
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : s
}

function formatDeadline(dateStr) {
  if (!dateStr) return null
  const [y, m, d] = dateStr.split('-').map(Number)
  return new Date(y, m - 1, d).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' })
}

function joinNames(names) {
  if (names.length <= 1) return names[0] || ''
  if (names.length === 2) return `${names[0]} and ${names[1]}`
  return `${names.slice(0, -1).join(', ')}, and ${names[names.length - 1]}`
}

function buildHtml({ firstName, partnerFirstNames, body, rsvpUrl, deadlineText, isConfirmed, meals }) {
  const greeting = `Dear ${joinNames([firstName, ...partnerFirstNames])},`

  const mealList = meals.map(m => `<strong>${m.name}</strong>: ${capitalize(m.meal)}`).join('<br>')

  // Admins can place a {{meals}} token in the body where the meal list should appear;
  // if they don't, fall back to appending it as its own line after the body.
  let bodyHtml = body.replace(/\n/g, '<br>')
  if (bodyHtml.includes('{{meals}}')) {
    bodyHtml = bodyHtml.replace(/\{\{meals\}\}/g, mealList)
  } else if (meals.length > 0) {
    bodyHtml += `<br><br>${mealList}`
  }

  const cta = isConfirmed ? '' : `
      <table cellpadding="0" cellspacing="0" style="margin:40px auto 0;">
        <tr><td align="center" style="background:#C46420;border-radius:100px;">
          <a href="${rsvpUrl}" style="display:block;padding:15px 48px;color:white;text-decoration:none;font-family:Arial,sans-serif;font-size:12px;font-weight:700;letter-spacing:0.1em;text-transform:uppercase;">RSVP Now</a>
        </td></tr>
      </table>
      ${deadlineText ? `<p style="margin:36px 0 0;font-family:Arial,sans-serif;font-size:13px;color:#9A8A7A;line-height:1.7;font-style:italic;text-align:center;">
        Kindly respond by ${deadlineText}.
      </p>` : ''}`

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Rod &amp; Paean</title>
</head>
<body style="margin:0;padding:0;background:#0E0406;">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#FAF8F5;padding:48px 16px;">
<tr><td align="center">
<table width="580" cellpadding="0" cellspacing="0" style="max-width:580px;width:100%;">

  <tr>
    <td style="padding:0 0 40px;text-align:center;">
      <h1 style="margin:0 0 8px;font-family:Georgia,'Times New Roman',serif;font-size:38px;font-weight:400;font-style:italic;color:#1A1A1A;letter-spacing:0.01em;">Rod &amp; Paean</h1>
      <p style="margin:0;font-family:Arial,sans-serif;font-size:11px;color:#9A8A7A;letter-spacing:0.18em;text-transform:uppercase;">March 27, 2027 &nbsp;&middot;&nbsp; Laguna Beach, CA</p>
    </td>
  </tr>

  <tr>
    <td style="background:#FFFFFF;border-radius:20px;border:1px solid #E8E0D8;padding:48px 52px;">
      <p style="margin:0 0 24px;font-family:Georgia,serif;font-size:16px;color:#1A1A1A;line-height:1.8;">${greeting}</p>
      <p style="margin:0;font-family:Georgia,serif;font-size:16px;color:#2C2C2C;line-height:1.9;">${bodyHtml}</p>
      ${cta}
    </td>
  </tr>

</table>
</td></tr>
</table>
</body>
</html>`
}
