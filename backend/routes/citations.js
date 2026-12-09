const express = require('express');
const pool = require('../config/database');
const { authenticate, authorize } = require('../middleware/auth');
const { logAction } = require('../utils/auditLogger');
const { generateId, ID_PREFIXES } = require('../utils/idGenerator');
const etracsService = require('../utils/etracsService');
const citationsService = require('../modules/citations/citationsService');

const router = express.Router();

// All routes require authentication
router.use(authenticate);

// Helper function to parse dates from ISO format to DATE format (YYYY-MM-DD)
function parseDate(dateValue) {
  if (!dateValue) return null;
  // If it's an ISO datetime string, extract just the date part
  if (typeof dateValue === 'string' && dateValue.includes('T')) {
    return dateValue.split('T')[0];
  }
  // If it's already in YYYY-MM-DD format, return as is
  return dateValue;
}

// Generate ticket number
function generateTicketNumber() {
  const prefix = 'DG-' + new Date().getFullYear();
  const random = Math.floor(Math.random() * 100000).toString().padStart(5, '0');
  return prefix + '-' + random;
}

// Get all citations (with filters)
router.get('/', async (req, res) => {
  try {
    const result = await citationsService.listForUser(req.query);
    return res.json(result);
  } catch (error) {
    console.error('Get citations error:', error);
    return res.status(500).json({ error: 'Failed to fetch citations' });
  }
});

// Get citation statistics/report - must come before /:id route
router.get('/report/summary', async (req, res) => {
  try {
    const { dateFrom, dateTo } = req.query;

    let query = `
      SELECT 
        COUNT(*) as total_citations,
        SUM(fine_amount) as total_fines,
        COUNT(CASE WHEN payment_status = 'Paid' THEN 1 END) as paid_count,
        COUNT(CASE WHEN payment_status = 'Pending' THEN 1 END) as pending_count,
        COUNT(CASE WHEN payment_status IN ('Installment', 'Partially Paid') THEN 1 END) as installment_count,
        COUNT(CASE WHEN is_completed = true THEN 1 END) as completed_count
      FROM citations
      WHERE 1=1
    `;

    const params = [];

    if (dateFrom) {
      query += ' AND violation_date >= ?';
      params.push(dateFrom);
    }

    if (dateTo) {
      query += ' AND violation_date <= ?';
      params.push(dateTo);
    }

    const [results] = await pool.execute(query, params);

    res.json(results[0]);
  } catch (error) {
    console.error('Get citation report error:', error);
    res.status(500).json({ error: 'Failed to generate report' });
  }
});

// Get single citation
router.get('/:id', async (req, res) => {
  try {
    const citationId = req.params.id;
    console.log('=== GET citation by ID ===');
    console.log('Requested citation ID:', citationId);
    console.log('Citation ID length:', citationId.length);
    console.log('Citation ID type:', typeof citationId);

    // Debug: Log first 5 citations in DB
    const [allCitations] = await pool.execute('SELECT citation_id FROM citations LIMIT 5');
    console.log('Sample citation IDs in DB:', allCitations.map(c => c.citation_id));

    const [citations] = await pool.execute(
      `SELECT 
        c.*,
        u.full_name as issued_by_name,
        COALESCE(c.enforcer_name, e.full_name) as enforcer_name,
        COALESCE(c.enforcer_badge, e.badge_number) as enforcer_badge
      FROM citations c
      LEFT JOIN users u ON c.issued_by_user_id = u.user_id
      LEFT JOIN enforcers e ON c.enforcer_id = e.enforcer_id
      WHERE c.citation_id = ?`,
      [citationId]
    );

    console.log('Citations found:', citations.length);
    if (citations.length === 0) {
      console.log('No citation found. Debug info:');
      console.log('- Requested ID:', citationId);
      console.log('- Exact query: SELECT * FROM citations WHERE citation_id = ?');
    }

    if (citations.length === 0) {
      console.log('Citation not found for ID:', citationId);
      return res.status(404).json({ error: 'Citation not found' });
    }

    const citation = citations[0];
    
    // Handle violations - might be string or already parsed
    if (citation.violations) {
      if (typeof citation.violations === 'string') {
        try {
          citation.violations = JSON.parse(citation.violations);
        } catch (e) {
          console.warn('Could not parse violations:', e);
          citation.violations = [];
        }
      }
    }

    // Fetch payment history
    const [payments] = await pool.execute(
      `SELECT * FROM Citation_Payments WHERE citation_id = ? ORDER BY payment_date DESC`,
      [citationId]
    );

    // Compute effective payment status based on actual payments
    const totalPaid = payments.reduce((sum, p) => sum + Number(p.amount_paid), 0);
    if (totalPaid <= 0 && citation.payment_status === 'Paid') {
      citation.payment_status = 'Pending';
    } else if (totalPaid > 0 && totalPaid < Number(citation.fine_amount)) {
      citation.payment_status = 'Partially Paid';
    } else if (totalPaid >= Number(citation.fine_amount) && Number(citation.fine_amount) > 0) {
      citation.payment_status = 'Paid';
    }

    console.log('Citation fetched:', citation.citation_id, 'with', payments.length, 'payments');
    res.json({
      data: citation,
      payments: payments || []
    });
  } catch (error) {
    console.error('Get citation error:', error);
    res.status(500).json({ error: 'Failed to fetch citation' });
  }
});

// Create new citation
router.post('/', authorize('SuperAdmin', 'Admin', 'Traffic Officer', 'Citation Manager', 'Assessor'), async (req, res) => {
  try {
    const created = await citationsService.create(req.body, req.user.user_id);
    const enforcerNote = req.body.enforcerId ? ` by enforcer ${req.body.enforcerId}` : '';
    await logAction(
      req.user.user_id,
      'CREATE_CITATION',
      `Created citation ticket: ${created.ticket_number}${enforcerNote}`,
      created.citation_id
    );
    res.status(201).json({
      message: 'Citation created successfully',
      citation_id: created.citation_id,
      ticket_number: created.ticket_number,
    });
  } catch (error) {
    console.error('Create citation error:', error);
    res.status(500).json({ error: error.message || 'Failed to create citation' });
  }
});

// Update citation
router.put('/:id', authorize('SuperAdmin', 'Admin', 'Traffic Officer', 'Citation Manager', 'Assessor'), async (req, res) => {
  try {
    const citationId = req.params.id;
    const {
      ticketNumber,
      driverName,
      driverAddress,
      driverContact,
      licenseNumber,
      licenseExpiry,
      vehicleType,
      vehicleColor,
      plateNumber,
      vehicleRegistration,
      vehicleOwner,
      ownerName,
      ownerAddress,
      ownerContact,
      violationLocation,
      violationTime,
      violationDate,
      remarks,
      paymentStatus,
      fineAmount,
      isCompleted,
      enforcerName,
      enforcerBadge,
      enforcerId,
      witnessName,
      supervisorName,
      violations,
      otherViolations,
    } = req.body;

    const [citation] = await pool.execute(
      'SELECT * FROM citations WHERE citation_id = ?',
      [citationId]
    );

    if (citation.length === 0) {
      return res.status(404).json({ error: 'Citation not found' });
    }

    let updateQuery = 'UPDATE citations SET ';
    const updateParams = [];
    const updateFields = [];

    // Build dynamic update query based on provided fields
    if (ticketNumber !== undefined) {
      updateFields.push('ticket_number = ?');
      updateParams.push(ticketNumber);
    }
    if (driverName !== undefined) {
      updateFields.push('driver_name = ?');
      updateParams.push(driverName);
    }
    if (driverAddress !== undefined) {
      updateFields.push('driver_address = ?');
      updateParams.push(driverAddress);
    }
    if (driverContact !== undefined) {
      updateFields.push('driver_contact = ?');
      updateParams.push(driverContact);
    }
    if (licenseNumber !== undefined) {
      updateFields.push('license_number = ?');
      updateParams.push(licenseNumber);
    }
    if (licenseExpiry !== undefined) {
      updateFields.push('license_expiry = ?');
      updateParams.push(parseDate(licenseExpiry));
    }
    if (vehicleType !== undefined) {
      updateFields.push('vehicle_type = ?');
      updateParams.push(vehicleType);
    }
    if (vehicleColor !== undefined) {
      updateFields.push('vehicle_color = ?');
      updateParams.push(vehicleColor);
    }
    if (plateNumber !== undefined) {
      updateFields.push('plate_number = ?');
      updateParams.push(plateNumber);
    }
    if (vehicleRegistration !== undefined) {
      updateFields.push('vehicle_registration = ?');
      updateParams.push(vehicleRegistration);
    }
    if (vehicleOwner !== undefined) {
      updateFields.push('vehicle_owner = ?');
      updateParams.push(vehicleOwner);
    }
    if (ownerName !== undefined) {
      updateFields.push('owner_name = ?');
      updateParams.push(ownerName);
    }
    if (ownerAddress !== undefined) {
      updateFields.push('owner_address = ?');
      updateParams.push(ownerAddress);
    }
    if (ownerContact !== undefined) {
      updateFields.push('owner_contact = ?');
      updateParams.push(ownerContact);
    }
    if (violationLocation !== undefined) {
      updateFields.push('violation_location = ?');
      updateParams.push(violationLocation);
    }
    if (violationTime !== undefined) {
      updateFields.push('violation_time = ?');
      updateParams.push(violationTime || null);
    }
    if (violationDate !== undefined) {
      updateFields.push('violation_date = ?');
      updateParams.push(parseDate(violationDate));
    }
    if (remarks !== undefined) {
      updateFields.push('remarks = ?');
      updateParams.push(remarks);
    }
    if (paymentStatus !== undefined) {
      updateFields.push('payment_status = ?');
      updateParams.push(paymentStatus);
    }
    if (fineAmount !== undefined) {
      updateFields.push('fine_amount = ?');
      updateParams.push(fineAmount);
    }
    if (isCompleted !== undefined) {
      updateFields.push('is_completed = ?');
      updateParams.push(isCompleted);
    }
    if (enforcerName !== undefined) {
      updateFields.push('enforcer_name = ?');
      updateParams.push(enforcerName);
    }
    if (enforcerBadge !== undefined) {
      updateFields.push('enforcer_badge = ?');
      updateParams.push(enforcerBadge);
    }
    if (enforcerId !== undefined) {
      updateFields.push('enforcer_id = ?');
      updateParams.push(enforcerId || null);
    }
    if (witnessName !== undefined) {
      updateFields.push('witness_name = ?');
      updateParams.push(witnessName);
    }
    if (supervisorName !== undefined) {
      updateFields.push('supervisor_name = ?');
      updateParams.push(supervisorName);
    }
    if (violations !== undefined) {
      updateFields.push('violations = ?');
      updateParams.push(JSON.stringify(violations));
    }
    if (otherViolations !== undefined) {
      updateFields.push('other_violations = ?');
      updateParams.push(otherViolations || null);
    }

    if (updateFields.length === 0) {
      return res.status(400).json({ error: 'No fields to update' });
    }

    updateQuery += updateFields.join(', ') + ', updated_at = NOW() WHERE citation_id = ?';
    updateParams.push(citationId);

    await pool.execute(updateQuery, updateParams);

    // If enforcer_id changed, move the citation count/fine between enforcers
    if (enforcerId !== undefined) {
      const oldEnforcerId = citation[0].enforcer_id;
      const newEnforcerId = enforcerId || null;
      const fineAmt = parseFloat(fineAmount ?? citation[0].fine_amount) || 0;

      if (oldEnforcerId !== newEnforcerId) {
        if (oldEnforcerId) {
          await pool.execute(
            `UPDATE enforcers
             SET citations_issued = GREATEST(0, citations_issued - 1),
                 total_fines = GREATEST(0, total_fines - ?)
             WHERE enforcer_id = ?`,
            [fineAmt, oldEnforcerId]
          );
        }
        if (newEnforcerId) {
          await pool.execute(
            `UPDATE enforcers
             SET citations_issued = citations_issued + 1,
                 total_fines = total_fines + ?
             WHERE enforcer_id = ?`,
            [fineAmt, newEnforcerId]
          );
        }
      }
    }

    // Log action
    await logAction(req.user.user_id, 'UPDATE_CITATION', `Updated citation: ${citationId}`, citationId);

    res.json({ message: 'Citation updated successfully' });
  } catch (error) {
    console.error('Update citation error:', error);
    res.status(500).json({ error: 'Failed to update citation' });
  }
});

// Delete citation
router.delete('/:id', authorize('Admin', 'SuperAdmin', 'Citation Manager'), async (req, res) => {
  try {
    const citationId = req.params.id;

    const [citation] = await pool.execute(
      'SELECT * FROM citations WHERE citation_id = ?',
      [citationId]
    );

    if (citation.length === 0) {
      return res.status(404).json({ error: 'Citation not found' });
    }

    // Delete associated payments first (cascade delete)
    await pool.execute('DELETE FROM citation_payments WHERE citation_id = ?', [citationId]);

    // Then delete the citation
    await pool.execute('DELETE FROM citations WHERE citation_id = ?', [citationId]);

    // Decrement enforcer stats if this citation was linked to an enforcer
    if (citation[0].enforcer_id) {
      await pool.execute(
        `UPDATE enforcers
         SET citations_issued = GREATEST(0, citations_issued - 1),
             total_fines = GREATEST(0, total_fines - ?)
         WHERE enforcer_id = ?`,
        [parseFloat(citation[0].fine_amount) || 0, citation[0].enforcer_id]
      );
    }

    // Log action
    await logAction(req.user.user_id, 'DELETE_CITATION', `Deleted citation: ${citationId}`, citationId);

    res.json({ message: 'Citation deleted successfully' });
  } catch (error) {
    console.error('Delete citation error:', error);
    res.status(500).json({ error: 'Failed to delete citation' });
  }
});

// Record citation payment
router.post('/:id/payment', authorize('SuperAdmin', 'Admin', 'Traffic Officer', 'Citation Manager'), async (req, res) => {
  try {
    const created = await citationsService.recordPayment(
      req.params.id,
      req.body,
      req.user.user_id
    );
    await logAction(
      req.user.user_id,
      'RECORD_CITATION_PAYMENT',
      `Recorded payment for citation: ${created.citation_id}`,
      created.citation_id
    );
    res.status(201).json({
      message: 'Payment recorded successfully',
      payment_id: created.payment_id,
      status: created.status,
    });
  } catch (error) {
    console.error('Record payment error:', error);
    if (error.status) return res.status(error.status).json({ error: error.message });
    res.status(500).json({ error: 'Failed to record payment' });
  }
});

// Delete a payment record
router.delete('/:id/payment/:paymentId', authorize('SuperAdmin', 'Admin', 'Traffic Officer', 'Citation Manager'), async (req, res) => {
  try {
    const deleted = await citationsService.deletePayment(req.params.id, req.params.paymentId);
    await logAction(
      req.user.user_id,
      'DELETE_CITATION_PAYMENT',
      `Deleted payment ${deleted.payment_id} for citation: ${deleted.citation_id}`,
      deleted.citation_id
    );
    res.json({ message: 'Payment deleted successfully', status: deleted.status });
  } catch (error) {
    console.error('Delete payment error:', error);
    if (error.status) return res.status(error.status).json({ error: error.message });
    res.status(500).json({ error: 'Failed to delete payment' });
  }
});

// Update an existing payment record (receipt number, amount, payment date)
router.put('/:id/payment/:paymentId', authorize('SuperAdmin', 'Admin', 'Traffic Officer', 'Citation Manager'), async (req, res) => {
  try {
    const updated = await citationsService.updatePayment(
      req.params.id,
      req.params.paymentId,
      req.body
    );
    await logAction(
      req.user.user_id,
      'UPDATE_CITATION_PAYMENT',
      `Updated payment ${updated.payment_id} for citation: ${updated.citation_id}`,
      updated.citation_id
    );
    res.json({ message: 'Payment updated successfully', status: updated.status });
  } catch (error) {
    console.error('Update payment error:', error);
    if (error.status) return res.status(error.status).json({ error: error.message });
    res.status(500).json({ error: 'Failed to update payment' });
  }
});

// Get audit trail for a citation
router.get('/:id/audit-trail', async (req, res) => {
  try {
    const citationId = req.params.id;

    // Verify citation exists
    const [citation] = await pool.execute(
      'SELECT * FROM citations WHERE citation_id = ?',
      [citationId]
    );

    if (citation.length === 0) {
      return res.status(404).json({ error: 'Citation not found' });
    }

    // Get audit logs for this citation
    const [auditLogs] = await pool.execute(
      `SELECT 
        a.log_id, 
        a.user_id, 
        a.action, 
        a.details, 
        a.timestamp,
        u.full_name as user_name,
        u.username as user_email
      FROM audit_trail a
      LEFT JOIN users u ON a.user_id = u.user_id
      WHERE a.resource_id = ?
      ORDER BY a.timestamp DESC`,
      [citationId]
    );

    res.json({ data: auditLogs });
  } catch (error) {
    console.error('Get audit trail error:', error);
    res.status(500).json({ error: 'Failed to fetch audit trail' });
  }
});

// ==================== eTracs Integration Endpoints ====================

// Verify driver with eTracs (check for possible duplicates)
router.get('/etracs/verify-driver', async (req, res) => {
  try {
    const { firstname, lastname, middlename, birthdate } = req.query;

    if (!firstname && !lastname) {
      return res.status(400).json({ error: 'At least firstname or lastname is required' });
    }

    const duplicates = await etracsService.checkDuplicateEntity({
      firstname: firstname || '',
      lastname: lastname || '',
      middlename: middlename || '',
      birthdate: birthdate || ''
    });

    // Group by match score for easier frontend handling
    const highMatch = duplicates.filter(d => d.match_score >= 80);
    const mediumMatch = duplicates.filter(d => d.match_score >= 50 && d.match_score < 80);
    const lowMatch = duplicates.filter(d => d.match_score < 50);

    res.json({
      criteria: { firstname, lastname, middlename, birthdate },
      all_results: duplicates,
      high_match: highMatch,    // 80-100%
      medium_match: mediumMatch,  // 50-79%
      low_match: lowMatch,       // <50%
      exact_match: duplicates.find(d => d.match_score === 100) || null
    });
  } catch (error) {
    console.error('eTracs verify driver error:', error);
    res.status(500).json({ error: error.message || 'Failed to verify driver with eTracs' });
  }
});

// Link a citation to an eTracs entity
router.post('/:id/link-etracs-entity', authorize('SuperAdmin', 'Admin', 'Traffic Officer', 'Citation Manager'), async (req, res) => {
  try {
    const citationId = req.params.id;
    const { etracs_objid } = req.body;

    if (!etracs_objid) {
      return res.status(400).json({ error: 'eTracs entity ID (objid) is required' });
    }

    // Verify citation exists
    const [citation] = await pool.execute(
      'SELECT * FROM citations WHERE citation_id = ?',
      [citationId]
    );

    if (citation.length === 0) {
      return res.status(404).json({ error: 'Citation not found' });
    }

    // Get eTracs entity details for validation
    const etracsEntity = await etracsService.getEntity(etracs_objid);

    // Update citation with eTracs link
    await pool.execute(
      'UPDATE citations SET etracs_objid = ? WHERE citation_id = ?',
      [etracs_objid, citationId]
    );

    await logAction(req.user.user_id, 'LINK_ETRACS_ENTITY', `Linked citation ${citationId} to eTracs entity ${etracs_objid}`);

    res.json({
      message: 'Citation linked to eTracs entity',
      citation_id: citationId,
      etracs_objid,
      etracs_entity_name: etracsEntity.name
    });
  } catch (error) {
    console.error('Link eTracs entity error:', error);
    if (error.status === 404) {
      return res.status(404).json({ error: 'eTracs entity not found' });
    }
    res.status(500).json({ error: error.message || 'Failed to link eTracs entity' });
  }
});

// Get eTracs entity linked to a citation
router.get('/:id/etracs-entity', async (req, res) => {
  try {
    const citationId = req.params.id;

    const [citation] = await pool.execute(
      'SELECT etracs_objid FROM citations WHERE citation_id = ?',
      [citationId]
    );

    if (citation.length === 0) {
      return res.status(404).json({ error: 'Citation not found' });
    }

    if (!citation[0].etracs_objid) {
      return res.status(404).json({ error: 'Citation is not linked to an eTracs entity' });
    }

    const entity = await etracsService.getEntityWithIndividuals(citation[0].etracs_objid);

    res.json({
      source: 'eTracs',
      ...entity
    });
  } catch (error) {
    console.error('Get eTracs entity for citation error:', error);
    if (error.status === 404) {
      return res.status(404).json({ error: 'eTracs entity not found' });
    }
    res.status(500).json({ error: error.message || 'Failed to fetch eTracs entity' });
  }
});

// Search eTracs for entities (for driver lookup during citation creation)
router.get('/etracs/search', async (req, res) => {
  try {
    const { search = '', page = 1 } = req.query;

    const etracsResult = await etracsService.searchEntities(search, page);

    res.json({
      source: 'eTracs',
      search,
      ...etracsResult
    });
  } catch (error) {
    console.error('eTracs search error:', error);
    res.status(500).json({ error: error.message || 'Failed to search eTracs' });
  }
});

module.exports = router;
