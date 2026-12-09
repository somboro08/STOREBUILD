import 'dart:async';
import 'package:flutter/material.dart';
import '../data.dart';
import '../services/services.dart';
import '../services/api_services.dart';
import '../state.dart';
import '../theme.dart';
import '../widgets/helpers.dart';

enum PayOutcome { success, retry, abandoned }

/// Attente de la validation du paiement sur le téléphone. Interroge le serveur toutes les 3 s ; gère succès, échec (avec raison), expiration et annulation.
class PaymentWaitScreen extends StatefulWidget {
  final Map<String, dynamic> intent;
  const PaymentWaitScreen({super.key, required this.intent});
  @override
  State<PaymentWaitScreen> createState() => _PaymentWaitScreenState();
}

class _PaymentWaitScreenState extends State<PaymentWaitScreen> {
  late Map<String, dynamic> it = widget.intent;
  Timer? _poll, _tick;
  int left = 0, misses = 0;

  String get status => '${it['status']}';
  bool get waiting => status == 'requires_payment' || status == 'processing';

  @override
  void initState() {
    super.initState();
    _recount();
    _poll = Timer.periodic(Duration(seconds: 3), (_) => _refresh());
    _tick = Timer.periodic(Duration(seconds: 1), (_) => setState(_recount));
    _refresh();
  }

  void _recount() {
    final exp = DateTime.tryParse('${it['expiresAt']}');
    left = exp == null ? 0 : exp.difference(DateTime.now()).inSeconds.clamp(0, 36000);
  }

  Future<void> _refresh() async {
    if (!waiting) return;
    try {
      final r = await Services.pay!.intent('${it['id']}');
      misses = 0;
      if (!mounted) return;
      setState(() => it = Map<String, dynamic>.from(r['intent']));
      if (status == 'succeeded') _done(PayOutcome.success);
    } catch (_) {
      misses++; // réseau coupé : on continue d'essayer, le paiement n'est pas perdu
    }
  }

  void _done(PayOutcome o) {
    _poll?.cancel();
    _tick?.cancel();
    if (mounted) Navigator.pop(context, o);
  }

  Future<void> _cancel() async {
    if (!await confirmDialog(context, 'Abandonner le paiement ?', 'Si tu as déjà validé sur ton téléphone, le paiement sera pris en compte.', ok: 'Abandonner', danger: true)) return;
    try {
      await Services.pay!.cancel('${it['id']}');
      _done(PayOutcome.abandoned);
    } on ApiException catch (e) {
      if (e.code == 'already_paid') return _done(PayOutcome.success);
      if (mounted) toast(context, e.message);
    } catch (_) {
      if (mounted) toast(context, 'Réseau indisponible, réessaie');
    }
  }

  @override
  void dispose() {
    _poll?.cancel();
    _tick?.cancel();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final failure = it['failure'] as Map?;
    final review = status == 'review';
    return WillPopScope(
      onWillPop: () async {
        if (waiting) await _cancel();
        return false;
      },
      child: Scaffold(
        appBar: AppBar(title: Text('Paiement', style: TextStyle(fontSize: 20, fontWeight: FontWeight.w500)), automaticallyImplyLeading: !waiting),
        body: Center(
          child: Padding(
            padding: EdgeInsets.all(28),
            child: Column(mainAxisSize: MainAxisSize.min, children: [
              if (waiting) ...[
                SizedBox(width: 56, height: 56, child: CircularProgressIndicator(strokeWidth: 4, color: C.green)),
                SizedBox(height: 24),
                Text('Valide le paiement sur ton téléphone', textAlign: TextAlign.center, style: TextStyle(fontSize: 20, fontWeight: FontWeight.w600)),
                SizedBox(height: 10),
                Text('${fmtInt((it['amount'] as num?)?.toInt() ?? 0)} FCFA via ${it['network']} · ${it['phone']}', textAlign: TextAlign.center, style: TextStyle(color: C.sub, fontSize: 15)),
                SizedBox(height: 6),
                Text('Entre ton code secret quand ton opérateur te le demande.', textAlign: TextAlign.center, style: TextStyle(color: C.sub, fontSize: 13.5)),
                SizedBox(height: 18),
                Text('Temps restant : ${left ~/ 60}:${(left % 60).toString().padLeft(2, '0')}', style: TextStyle(color: C.green, fontWeight: FontWeight.w600)),
                if (misses >= 3) Padding(padding: EdgeInsets.only(top: 10), child: Text('Connexion instable… on continue de vérifier.', style: TextStyle(color: Colors.orange, fontSize: 13))),
                SizedBox(height: 28),
                TextButton(onPressed: _cancel, child: Text('Abandonner', style: TextStyle(color: Colors.redAccent))),
              ] else if (review) ...[
                Icon(Icons.hourglass_top, size: 56, color: Colors.orange),
                SizedBox(height: 18),
                Text('Paiement en cours de vérification', textAlign: TextAlign.center, style: TextStyle(fontSize: 20, fontWeight: FontWeight.w600)),
                SizedBox(height: 10),
                Text('Ton paiement demande une vérification. Tu seras prévenu(e) dès que ta commande est confirmée.', textAlign: TextAlign.center, style: TextStyle(color: C.sub)),
                SizedBox(height: 24),
                FilledButton(style: FilledButton.styleFrom(backgroundColor: C.green, foregroundColor: Colors.black, minimumSize: Size(220, 48)), onPressed: () => _done(PayOutcome.abandoned), child: Text('Compris')),
              ] else ...[
                Icon(Icons.error_outline, size: 60, color: Colors.redAccent),
                SizedBox(height: 18),
                Text('Paiement non abouti', style: TextStyle(fontSize: 22, fontWeight: FontWeight.w600)),
                SizedBox(height: 10),
                Text('${failure?['message'] ?? 'Le paiement n\'a pas pu être effectué.'}', textAlign: TextAlign.center, style: TextStyle(color: C.sub, fontSize: 15)),
                SizedBox(height: 6),
                Text('Tu n\'as pas été débité(e) pour ce paiement.', textAlign: TextAlign.center, style: TextStyle(color: C.sub, fontSize: 13)),
                SizedBox(height: 26),
                if (failure == null || failure['retryable'] != false)
                  FilledButton(style: FilledButton.styleFrom(backgroundColor: C.green, foregroundColor: Colors.black, minimumSize: Size(220, 48)), onPressed: () => _done(PayOutcome.retry), child: Text('Réessayer')),
                SizedBox(height: 10),
                TextButton(onPressed: () => _done(PayOutcome.abandoned), child: Text('Annuler la commande', style: TextStyle(color: C.sub))),
              ],
            ]),
          ),
        ),
      ),
    );
  }
}
