const { query, getClient } = require('../../config/db');
const { uploadFile, getPresignedUrl } = require('../../config/minio');
const { hasFullStoreAccess } = require('../../middleware/auth');

// ── Templates ──────────────────────────────────────────────────

exports.listTemplates = async (req, res) => {
  try {
    // Optional ?status=published (used by the audit picker); admin screens omit it to manage drafts too
    const { status } = req.query;
    const params = [req.user.brand_id];
    let statusFilter = '';
    if (status) { params.push(status); statusFilter = ` AND t.status=$${params.length}`; }
    const { rows } = await query(
      `SELECT t.*, COUNT(DISTINCT atc.id) as category_count
       FROM audit_templates t
       LEFT JOIN audit_template_categories atc ON atc.template_id = t.id
       WHERE t.brand_id=$1${statusFilter} GROUP BY t.id ORDER BY t.name`,
      params
    );
    res.json(rows);
  } catch (err) { res.status(500).json({ error: 'Failed to list templates' }); }
};

exports.createTemplate = async (req, res) => {
  try {
    const { name, description, categories = [] } = req.body;
    const { rows } = await query(
      `INSERT INTO audit_templates(brand_id, name, description, created_by)
       VALUES($1,$2,$3,$4) RETURNING *`,
      [req.user.brand_id, name, description, req.user.id]
    );
    const tmpl = rows[0];
    for (const [i, cat] of categories.entries()) {
      const { rows: catRows } = await query(
        `INSERT INTO audit_template_categories(template_id, name, weight, sort_order)
         VALUES($1,$2,$3,$4) RETURNING id`,
        [tmpl.id, cat.name, cat.weight || 1.0, i]
      );
      for (const [j, q] of (cat.questions || []).entries()) {
        await query(
          `INSERT INTO audit_template_questions
            (category_id, text, type, weight, required, required_photo, is_critical, pass_criteria, sort_order)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
          [catRows[0].id, q.text, q.type || 'yes_no', q.weight || 1, q.required || false,
           q.required_photo || false, q.is_critical || false, q.pass_criteria || null, j]
        );
      }
    }
    res.status(201).json(tmpl);
  } catch (err) { console.error(err); res.status(500).json({ error: 'Failed to create template' }); }
};

exports.getTemplate = async (req, res) => {
  try {
    const { rows: tmpl } = await query(
      `SELECT * FROM audit_templates WHERE id=$1 AND brand_id=$2`,
      [req.params.id, req.user.brand_id]
    );
    if (!tmpl.length) return res.status(404).json({ error: 'Template not found' });

    const { rows: cats } = await query(
      `SELECT * FROM audit_template_categories WHERE template_id=$1 ORDER BY sort_order`,
      [req.params.id]
    );
    for (const cat of cats) {
      const { rows: qs } = await query(
        `SELECT * FROM audit_template_questions WHERE category_id=$1 ORDER BY sort_order`,
        [cat.id]
      );
      cat.questions = qs;
    }
    res.json({ ...tmpl[0], categories: cats });
  } catch (err) { res.status(500).json({ error: 'Failed to get template' }); }
};

exports.updateTemplate = async (req, res) => {
  const client = await getClient();
  try {
    const { name, description, status, categories } = req.body;
    await client.query('BEGIN');

    // COALESCE keeps existing values when a field is not sent (e.g. publish/unpublish only sends status)
    const { rows: upd } = await client.query(
      `UPDATE audit_templates SET name=COALESCE($1,name), description=COALESCE($2,description),
              status=COALESCE($3,status), updated_at=NOW()
       WHERE id=$4 AND brand_id=$5 RETURNING id`,
      [name ?? null, description ?? null, status ?? null, req.params.id, req.user.brand_id]
    );
    if (!upd.length) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Template not found' }); }

    // Only touch categories/questions when the client actually sent them (publish toggle does not).
    if (Array.isArray(categories)) {
      // Save IN PLACE (match by id) instead of delete + re-insert: past audit answers and corrective
      // actions point at question ids, so questions that already exist must keep their id.
      const { rows: exCats } = await client.query(
        `SELECT * FROM audit_template_categories WHERE template_id=$1`, [req.params.id]);
      const { rows: exQs } = await client.query(
        `SELECT q.* FROM audit_template_questions q
         JOIN audit_template_categories c ON c.id = q.category_id WHERE c.template_id=$1`, [req.params.id]);
      const catById = new Map(exCats.map(c => [String(c.id), c]));
      const qById   = new Map(exQs.map(q => [String(q.id), q]));
      const keepCats = new Set();
      const keepQs   = new Set();
      // a field that was not sent keeps its stored value (older builders do not send every field)
      const pick = (sent, stored, dflt) => (sent !== undefined ? sent : (stored !== undefined && stored !== null ? stored : dflt));

      for (const [i, cat] of categories.entries()) {
        const exC = cat.id ? catById.get(String(cat.id)) : null;
        let catId;
        if (exC) {
          catId = exC.id;
          keepCats.add(String(catId));
          await client.query(
            `UPDATE audit_template_categories SET name=$1, weight=$2, sort_order=$3 WHERE id=$4`,
            [cat.name, pick(cat.weight, exC.weight, 1.0), i, catId]
          );
        } else {
          const { rows: ins } = await client.query(
            `INSERT INTO audit_template_categories(template_id, name, weight, sort_order)
             VALUES($1,$2,$3,$4) RETURNING id`,
            [req.params.id, cat.name, cat.weight || 1.0, i]
          );
          catId = ins[0].id;
          keepCats.add(String(catId));
        }

        for (const [j, q] of (cat.questions || []).entries()) {
          const exQ = q.id ? qById.get(String(q.id)) : null;
          if (exQ) {
            keepQs.add(String(exQ.id));
            await client.query(
              `UPDATE audit_template_questions
                  SET category_id=$1, text=$2, type=$3, weight=$4, required=$5,
                      required_photo=$6, is_critical=$7, pass_criteria=$8, sort_order=$9
                WHERE id=$10`,
              [catId, q.text, q.type || exQ.type || 'yes_no',
               pick(q.weight, exQ.weight, 1), pick(q.required, exQ.required, false),
               pick(q.required_photo, exQ.required_photo, false), pick(q.is_critical, exQ.is_critical, false),
               q.pass_criteria !== undefined ? (q.pass_criteria || null) : exQ.pass_criteria, j, exQ.id]
            );
          } else {
            const { rows: insQ } = await client.query(
              `INSERT INTO audit_template_questions
                (category_id, text, type, weight, required, required_photo, is_critical, pass_criteria, sort_order)
               VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
              [catId, q.text, q.type || 'yes_no', q.weight || 1, q.required || false,
               q.required_photo || false, q.is_critical || false, q.pass_criteria || null, j]
            );
            keepQs.add(String(insQ[0].id));
          }
        }
      }

      // Removed questions: only allowed when nothing refers to them
      for (const exQ of exQs) {
        if (keepQs.has(String(exQ.id))) continue;
        const { rows: used } = await client.query(
          `SELECT 1 FROM audit_responses WHERE question_id=$1
           UNION ALL SELECT 1 FROM corrective_actions WHERE question_id=$1 LIMIT 1`, [exQ.id]);
        if (used.length) {
          await client.query('ROLLBACK');
          return res.status(409).json({
            error: `The question "${exQ.text}" already has audit answers and cannot be removed. Edit its text instead, or unpublish this template and create a new one.`,
            code: 'QUESTION_HAS_RESPONSES',
          });
        }
        await client.query(`DELETE FROM audit_template_questions WHERE id=$1`, [exQ.id]);
      }
      for (const exC of exCats) {
        if (!keepCats.has(String(exC.id))) {
          await client.query(`DELETE FROM audit_template_categories WHERE id=$1`, [exC.id]);
        }
      }
    }

    await client.query('COMMIT');
    res.json({ message: 'Template updated' });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error(err);
    res.status(500).json({ error: 'Failed to update template' });
  } finally {
    client.release();
  }
};

exports.deleteTemplate = async (req, res) => {
  try {
    const { rows } = await query(
      `SELECT id FROM audit_templates WHERE id=$1 AND brand_id=$2`,
      [req.params.id, req.user.brand_id]
    );
    if (!rows.length) return res.status(404).json({ error: 'Template not found' });

    // Cascade: delete categories → questions → template
    const { rows: cats } = await query(
      `SELECT id FROM audit_template_categories WHERE template_id=$1`, [req.params.id]
    );
    for (const cat of cats) {
      await query(`DELETE FROM audit_template_questions WHERE category_id=$1`, [cat.id]);
    }
    await query(`DELETE FROM audit_template_categories WHERE template_id=$1`, [req.params.id]);
    await query(`DELETE FROM audit_templates WHERE id=$1 AND brand_id=$2`, [req.params.id, req.user.brand_id]);

    res.json({ message: 'Template deleted' });
  } catch (err) { console.error(err); res.status(500).json({ error: 'Failed to delete template' }); }
};

// ── Schedules ─────────────────────────────────────────────────

exports.listSchedules = async (req, res) => {
  try {
    const { store_id } = req.query;
    const params = [req.user.brand_id];
    let where = 'WHERE t.brand_id=$1';
    if (store_id) { params.push(store_id); where += ` AND s.store_id=$${params.length}`; }
    const { rows } = await query(
      `SELECT s.*, t.name as template_name, st.name as store_name
       FROM audit_schedules s
       JOIN audit_templates t ON t.id = s.template_id
       JOIN stores st ON st.id = s.store_id
       ${where} ORDER BY s.next_due`,
      params
    );
    res.json(rows);
  } catch (err) { res.status(500).json({ error: 'Failed to list schedules' }); }
};

exports.createSchedule = async (req, res) => {
  try {
    const { template_id, store_id, frequency, next_due, assigned_to, type } = req.body;
    // Verify template and store belong to this brand
    const { rows: tmplCheck } = await query(
      `SELECT id, status FROM audit_templates WHERE id=$1 AND brand_id=$2`,
      [template_id, req.user.brand_id]
    );
    if (!tmplCheck.length) return res.status(404).json({ error: 'Template not found' });
    if (tmplCheck[0].status !== 'published') {
      return res.status(400).json({ error: 'This template is not published', code: 'TEMPLATE_NOT_PUBLISHED' });
    }
    const { rows: storeCheck } = await query(
      `SELECT id FROM stores WHERE id=$1 AND brand_id=$2`,
      [store_id, req.user.brand_id]
    );
    if (!storeCheck.length) return res.status(404).json({ error: 'Store not found' });
    const { rows } = await query(
      `INSERT INTO audit_schedules(template_id,store_id,frequency,next_due,assigned_to,type)
       VALUES($1,$2,$3,$4,$5,$6) RETURNING *`,
      [template_id, store_id, frequency, next_due, assigned_to, type || 'scheduled']
    );
    res.status(201).json(rows[0]);
  } catch (err) { res.status(500).json({ error: 'Failed to create schedule' }); }
};

// ── Audits ────────────────────────────────────────────────────

exports.listAudits = async (req, res) => {
  try {
    const { store_id, status, from, to, page = 1, limit = 20 } = req.query;
    const offset = (page - 1) * limit;
    const params = [req.user.brand_id];
    let where = 'WHERE t.brand_id=$1';
    if (store_id) { params.push(store_id); where += ` AND a.store_id=$${params.length}`; }
    if (status)   { params.push(status);   where += ` AND a.status=$${params.length}`; }
    if (from)     { params.push(from);     where += ` AND a.started_at>=$${params.length}`; }
    if (to)       { params.push(to);       where += ` AND a.started_at<=$${params.length}`; }
    params.push(limit, offset);
    const { rows } = await query(
      `SELECT a.*, t.name as template_name, st.name as store_name, u.name as auditor_name
       FROM audits a
       JOIN audit_templates t ON t.id = a.template_id
       JOIN stores st ON st.id = a.store_id
       JOIN users u ON u.id = a.auditor_id
       ${where} ORDER BY a.started_at DESC
       LIMIT $${params.length-1} OFFSET $${params.length}`,
      params
    );
    res.json(rows);
  } catch (err) { res.status(500).json({ error: 'Failed to list audits' }); }
};

exports.startAudit = async (req, res) => {
  try {
    const { template_id, store_id, schedule_id } = req.body;
    const { gps } = req.body;
    // Verify template and store belong to this brand
    const { rows: tmplCheck } = await query(
      `SELECT id, status FROM audit_templates WHERE id=$1 AND brand_id=$2`,
      [template_id, req.user.brand_id]
    );
    if (!tmplCheck.length) return res.status(404).json({ error: 'Template not found' });
    if (tmplCheck[0].status !== 'published') {
      return res.status(400).json({ error: 'This template is not published', code: 'TEMPLATE_NOT_PUBLISHED' });
    }
    const { rows: storeCheck } = await query(
      `SELECT id FROM stores WHERE id=$1 AND brand_id=$2`,
      [store_id, req.user.brand_id]
    );
    if (!storeCheck.length) return res.status(404).json({ error: 'Store not found' });
    if (!hasFullStoreAccess(req.user)) {
      const { rows: assigned } = await query(
        `SELECT 1 FROM user_stores WHERE user_id=$1 AND store_id=$2`,
        [req.user.id, store_id]
      );
      if (!assigned.length) return res.status(403).json({ error: 'This store is not assigned to you', code: 'STORE_NOT_ASSIGNED' });
    }
    const { rows } = await query(
      `INSERT INTO audits
        (template_id, schedule_id, store_id, auditor_id, status,
         check_in_lat, check_in_lng, check_in_time, device_id, gps_verified)
       VALUES($1,$2,$3,$4,'in_progress',$5,$6,NOW(),$7,$8) RETURNING *`,
      [template_id, schedule_id || null, store_id, req.user.id,
       gps.lat, gps.lng, gps.device_id || null, req.gpsVerified]
    );
    res.status(201).json(rows[0]);
  } catch (err) { console.error(err); res.status(500).json({ error: 'Failed to start audit' }); }
};

exports.getAudit = async (req, res) => {
  try {
    const { rows: audit } = await query(
      `SELECT a.*, t.name as template_name, st.name as store_name, u.name as auditor_name
       FROM audits a
       JOIN audit_templates t ON t.id = a.template_id
       JOIN stores st ON st.id = a.store_id
       JOIN users u ON u.id = a.auditor_id
       WHERE a.id=$1 AND t.brand_id=$2`,
      [req.params.id, req.user.brand_id]
    );
    if (!audit.length) return res.status(404).json({ error: 'Audit not found' });

    // Load template categories + questions so the mobile form can render them
    const { rows: cats } = await query(
      `SELECT * FROM audit_template_categories WHERE template_id=$1 ORDER BY sort_order`,
      [audit[0].template_id]
    );
    for (const cat of cats) {
      const { rows: qs } = await query(
        `SELECT * FROM audit_template_questions WHERE category_id=$1 ORDER BY sort_order`,
        [cat.id]
      );
      cat.questions = qs;
    }

    const { rows: responses } = await query(
      `SELECT ar.*, atq.text as question_text, atq.type as question_type, atq.is_critical
       FROM audit_responses ar
       JOIN audit_template_questions atq ON atq.id = ar.question_id
       WHERE ar.audit_id=$1`,
      [req.params.id]
    );

    // Annotate each category with its score and per-question responses
    for (const cat of cats) {
      const catQs = cat.questions || [];
      const catQIds = new Set(catQs.map(q => String(q.id)));
      const catResps = responses.filter(r => catQIds.has(String(r.question_id)));
      const applicable = catResps.filter(r => r.response !== 'na');
      const pass = applicable.filter(r => r.response === 'yes' || r.response === 'photo_taken' || parseFloat(r.response) >= 3).length;
      cat.score = applicable.length ? Math.round((pass / applicable.length) * 100) : null;
      cat.questions = catQs.map(q => ({
        ...q,
        response: responses.find(r => String(r.question_id) === String(q.id)) || null,
      }));
    }

    res.json({ ...audit[0], categories: cats, responses });
  } catch (err) { res.status(500).json({ error: 'Failed to get audit' }); }
};

exports.uploadPhoto = async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
    const { rows: auditCheck } = await query(
      `SELECT a.id FROM audits a JOIN audit_templates t ON t.id = a.template_id WHERE a.id=$1 AND t.brand_id=$2`,
      [req.params.id, req.user.brand_id]
    );
    if (!auditCheck.length) return res.status(404).json({ error: 'Audit not found' });

    const ext = req.file.originalname.split('.').pop() || 'jpg';
    const objectName = `audits/${req.params.id}/${Date.now()}.${ext}`;
    const { Readable } = require('stream');
    const stream = Readable.from(req.file.buffer);
    await uploadFile(objectName, stream, req.file.size, req.file.mimetype);
    const url = await getPresignedUrl(objectName, 60 * 60 * 24 * 365);
    res.json({ url, object_name: objectName });
  } catch (err) { console.error(err); res.status(500).json({ error: 'Failed to upload photo' }); }
};

exports.saveResponse = async (req, res) => {
  try {
    const { question_id, response, notes, photo_url, photo_lat, photo_lng } = req.body;
    // Verify audit belongs to this brand
    const { rows: auditCheck } = await query(
      `SELECT a.id FROM audits a
       JOIN audit_templates t ON t.id = a.template_id
       WHERE a.id=$1 AND t.brand_id=$2`,
      [req.params.id, req.user.brand_id]
    );
    if (!auditCheck.length) return res.status(404).json({ error: 'Audit not found' });
    await query(
      `INSERT INTO audit_responses(audit_id,question_id,response,notes,photo_url,photo_lat,photo_lng,photo_ts)
       VALUES($1,$2,$3,$4,$5,$6,$7,NOW())
       ON CONFLICT(audit_id,question_id) DO UPDATE
       SET response=$3,notes=$4,photo_url=$5,photo_lat=$6,photo_lng=$7,photo_ts=NOW()`,
      [req.params.id, question_id, response, notes, photo_url, photo_lat, photo_lng]
    );
    res.json({ message: 'Response saved' });
  } catch (err) { res.status(500).json({ error: 'Failed to save response' }); }
};

exports.submitAudit = async (req, res) => {
  try {
    const auditId = req.params.id;

    // Fetch template with weights — verify brand ownership
    const { rows: auditRows } = await query(
      `SELECT a.* FROM audits a
       JOIN audit_templates t ON t.id = a.template_id
       WHERE a.id=$1 AND t.brand_id=$2`,
      [auditId, req.user.brand_id]
    );
    if (!auditRows.length) return res.status(404).json({ error: 'Audit not found' });
    const audit = auditRows[0];

    const { rows: cats } = await query(
      `SELECT * FROM audit_template_categories WHERE template_id=$1`, [audit.template_id]
    );
    const { rows: questions } = await query(
      `SELECT atq.*, atc.weight FROM audit_template_questions atq
       JOIN audit_template_categories atc ON atc.id = atq.category_id
       WHERE atc.template_id=$1`, [audit.template_id]
    );
    const { rows: responses } = await query(
      `SELECT * FROM audit_responses WHERE audit_id=$1`, [auditId]
    );

    // Calculate weighted score
    let totalWeight = 0, weightedScore = 0, criticalFail = false;
    const flaggedItems = [];

    for (const cat of cats) {
      const catQs = questions.filter(q => String(q.category_id) === String(cat.id));
      const catQIds = new Set(catQs.map(q => String(q.id)));
      const catResps = responses.filter(r => catQIds.has(String(r.question_id)));
      const applicable = catResps.filter(r => r.response !== 'na');
      const pass = applicable.filter(r => r.response === 'yes' || r.response === 'photo_taken' || parseFloat(r.response) >= 3).length;
      const catScore = applicable.length ? (pass / applicable.length) * 100 : 0;
      totalWeight += parseFloat(cat.weight || 1);
      weightedScore += catScore * parseFloat(cat.weight || 1);

      catQs.forEach(q => {
        const resp = responses.find(r => String(r.question_id) === String(q.id));
        const isNa = resp?.response === 'na';
        const isPass = resp && (resp.response === 'yes' || resp.response === 'photo_taken' || parseFloat(resp.response) >= 3);
        const isFail = !isNa && !isPass;
        if (isFail) {
          if (q.is_critical) criticalFail = true;
          flaggedItems.push({ question_id: q.id, text: q.text, is_critical: q.is_critical });
        }
      });
    }

    const finalScore = totalWeight ? weightedScore / totalWeight : 0;
    const { rows: threshold } = await query(
      `SELECT b.id FROM brands b WHERE b.id=$1`, [req.user.brand_id]
    );
    const brandThreshold = 70; // default; will be configurable per brand
    const passed = !criticalFail && finalScore >= brandThreshold;

    await query(
      `UPDATE audits SET status='submitted', score=$1, passed=$2, brand_threshold=$3,
         submitted_at=NOW(), gps_verified=$4
       WHERE id=$5`,
      [finalScore.toFixed(2), passed, brandThreshold, req.gpsVerified, auditId]
    );

    // Auto-create corrective actions for failed items
    for (const item of flaggedItems) {
      await query(
        `INSERT INTO corrective_actions(audit_id,question_id,store_id,description,assigned_to,sla_hours,due_at)
         VALUES($1,$2,$3,$4,$5,48,NOW()+INTERVAL '48 hours')`,
        [auditId, item.question_id, audit.store_id, item.text, null]
      );
    }

    res.json({ score: finalScore.toFixed(2), passed, flagged_items: flaggedItems });
  } catch (err) { console.error(err); res.status(500).json({ error: 'Failed to submit audit' }); }
};

exports.listCorrectiveActions = async (req, res) => {
  try {
    const { store_id, status } = req.query;
    const params = [req.user.brand_id];
    let where = 'WHERE st.brand_id=$1';
    if (store_id) { params.push(store_id); where += ` AND ca.store_id=$${params.length}`; }
    if (status)   { params.push(status);   where += ` AND ca.status=$${params.length}`; }
    const { rows } = await query(
      `SELECT ca.*, st.name as store_name, u.name as assigned_to_name
       FROM corrective_actions ca
       JOIN stores st ON st.id = ca.store_id
       LEFT JOIN users u ON u.id = ca.assigned_to
       ${where} ORDER BY ca.due_at`,
      params
    );
    res.json(rows);
  } catch (err) { res.status(500).json({ error: 'Failed to list corrective actions' }); }
};

exports.updateCorrectiveAction = async (req, res) => {
  try {
    const { assigned_to, status } = req.body;
    await query(
      `UPDATE corrective_actions SET assigned_to=$1, status=$2, updated_at=NOW()
       WHERE id=$3
         AND store_id IN (SELECT id FROM stores WHERE brand_id=$4)`,
      [assigned_to, status, req.params.id, req.user.brand_id]
    );
    res.json({ message: 'Corrective action updated' });
  } catch (err) { res.status(500).json({ error: 'Failed to update corrective action' }); }
};

exports.resolveCorrectiveAction = async (req, res) => {
  try {
    const { resolution_notes } = req.body;
    await query(
      `UPDATE corrective_actions SET status='resolved', resolution_notes=$1,
         resolved_at=NOW(), updated_at=NOW()
       WHERE id=$2
         AND store_id IN (SELECT id FROM stores WHERE brand_id=$3)`,
      [resolution_notes, req.params.id, req.user.brand_id]
    );
    res.json({ message: 'Corrective action resolved' });
  } catch (err) { res.status(500).json({ error: 'Failed to resolve corrective action' }); }
};

exports.storeReport = async (req, res) => {
  try {
    const { rows } = await query(
      `SELECT a.id, a.score, a.passed, a.submitted_at, t.name as template_name, u.name as auditor
       FROM audits a
       JOIN audit_templates t ON t.id = a.template_id
       JOIN users u ON u.id = a.auditor_id
       JOIN stores st ON st.id = a.store_id
       WHERE a.store_id=$1 AND st.brand_id=$2 AND a.status='submitted'
       ORDER BY a.submitted_at DESC LIMIT 50`,
      [req.params.storeId, req.user.brand_id]
    );
    res.json(rows);
  } catch (err) { res.status(500).json({ error: 'Failed to get store report' }); }
};

exports.benchmarks = async (req, res) => {
  try {
    const { rows } = await query(
      `SELECT st.id, st.name, st.format,
              ROUND(AVG(a.score)::numeric, 2) as avg_score,
              COUNT(a.id) as audit_count,
              SUM(CASE WHEN a.passed THEN 1 ELSE 0 END) as passed_count
       FROM stores st
       LEFT JOIN audits a ON a.store_id = st.id AND a.status='submitted'
       WHERE st.brand_id=$1
       GROUP BY st.id ORDER BY avg_score DESC NULLS LAST`,
      [req.user.brand_id]
    );
    res.json(rows);
  } catch (err) { res.status(500).json({ error: 'Failed to get benchmarks' }); }
};
