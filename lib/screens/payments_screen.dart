import 'package:flutter/material.dart';
import '../brand.dart';
import '../data.dart';
import '../services/api_services.dart';
import '../services/pay_api.dart';
import '../services/services.dart';
import '../state.dart';
import '../theme.dart';
import '../widgets/helpers.dart';

/// Paiement en ligne facultatif : activation, caisse (solde disponible / en attente), comptes de retrait, retraits, relevé.
class PaymentsScreen extends StatefulWidget {
  final Channel channel;
  const PaymentsScreen({super.key, required this.channel});
  @override
  State<PaymentsScreen> createState() => _PaymentsScreenState();
}

class _PaymentsScreenState extends State<PaymentsScreen> {
  Map<String, dynamic>? m;
  List<dynamic> dests = [], statement = [], payouts = [];
  bool loading = true, busy = false;
  String? error;
  final legal = TextEditingController();
  String? _activateKey;

  PayApi get pay => Services.pay!;
  String get id => widget.channel.id;
  String get status => '${m?['status'] ?? 'inactive'}';

  @override
  void initState() {
    super.initState();
    if (Services.pay != null) _load();
  }

  String _msg(Object e) => e is ApiException ? e.message : 'Réseau indisponible, réessaie';

  Future<void> _load() async {
    setState(() {
      loading = true;
      error = null;
    });
    try {
      m = Map<String, dynamic>.from((await pay.merchant(id))['merchant']);
      if (status == 'active') {
        final r = await Future.wait([pay.destinations(id), pay.statement(id), pay.payouts(id)]);
        dests = r[0];
        statement = r[1];
        payouts = r[2];
      }
    } catch (e) {
      error = _msg(e);
    }
    if (mounted) setState(() => loading = false);
  }

  Future<void> _activate() async {
    if (legal.text.trim().length < 3) return toast(context, 'Indique le nom légal de ton activité');
    setState(() => busy = true);
    _activateKey ??= newIdemKey();
    try {
      await pay.activate(id, legal.text.trim(), _activateKey!);
      _activateKey = null;
      await _load();
      app.pull();
    } catch (e) {
      if (mounted) toast(context, _msg(e));
    }
    if (mounted) setState(() => busy = false);
  }

  int _fee(int amt) {
    final lim = Map<String, dynamic>.from(m?['limits'] ?? {});
    final rate = (lim['payoutFeeRate'] as num?)?.toDouble() ?? 0.01;
    final min = (lim['payoutFeeMin'] as num?)?.toInt() ?? 100;
    final f = (amt * rate).round();
    return f < min ? min : f;
  }

  Future<void> _withdraw() async {
    final active = dests.where((d) => d['status'] == 'active').toList();
    if (active.isEmpty) return toast(context, 'Ajoute et vérifie d\'abord un compte de retrait');
    final amount = TextEditingController(text: '${m?['available'] ?? 0}');
    String dest = '${active.first['id']}';
    final key = newIdemKey(); // la même clé sert à tous les essais de CE retrait : aucun double retrait possible
    String? err;
    bool sending = false;
    await showDialog(
      context: context,
      builder: (d) => StatefulBuilder(
        builder: (d, set) {
          final amt = int.tryParse(amount.text.replaceAll(RegExp(r'\D'), '')) ?? 0;
          return AlertDialog(
            backgroundColor: C.bubble,
            title: Text('Retirer de l\'argent'),
            content: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.start, children: [
              Text('Disponible : ${fmtInt((m?['available'] as num?)?.toInt() ?? 0)} FCFA', style: TextStyle(color: C.sub)),
              SizedBox(height: 8),
              DropdownButtonFormField<String>(
                value: dest, dropdownColor: C.menu, decoration: InputDecoration(labelText: 'Vers'),
                items: [for (final x in active) DropdownMenuItem(value: '${x['id']}', child: Text(x['kind'] == 'bank' ? '${x['bankName'] ?? 'Banque'} ${x['account'] ?? ''}' : '${x['network']} ${x['phone'] ?? ''}'))],
                onChanged: (v) => set(() => dest = v!),
              ),
              TextField(controller: amount, keyboardType: TextInputType.number, onChanged: (_) => set(() {}), decoration: InputDecoration(labelText: 'Montant', suffixText: 'FCFA')),
              SizedBox(height: 8),
              if (amt > 0) Text('Frais ${fmtInt(_fee(amt))} F · tu reçois ${fmtInt((amt - _fee(amt)).clamp(0, 1 << 40))} F', style: TextStyle(color: C.green, fontSize: 13)),
              if (err != null) Padding(padding: EdgeInsets.only(top: 8), child: Text(err!, style: TextStyle(color: Colors.redAccent, fontSize: 13))),
            ]),
            actions: [
              TextButton(onPressed: sending ? null : () => Navigator.pop(d), child: Text('Annuler', style: TextStyle(color: C.sub))),
              TextButton(
                onPressed: sending
                    ? null
                    : () async {
                        set(() {
                          sending = true;
                          err = null;
                        });
                        try {
                          await pay.requestPayout(id, dest, amt, key);
                          if (d.mounted) Navigator.pop(d);
                          if (mounted) toast(context, 'Retrait demandé');
                        } catch (e) {
                          set(() {
                            sending = false;
                            err = _msg(e);
                          });
                        }
                      },
                child: Text('Retirer', style: TextStyle(color: C.green)),
              ),
            ],
          );
        },
      ),
    );
    await _load();
  }

  Future<void> _addDestination() async {
    var kind = 'mobile_money';
    var network = 'MTN MoMo';
    final holder = TextEditingController(text: m?['legalName'] ?? ''), phone = TextEditingController(), bank = TextEditingController(), account = TextEditingController();
    final key = newIdemKey();
    String? err;
    bool sending = false;
    Map<String, dynamic>? created;
    await showDialog(
      context: context,
      builder: (d) => StatefulBuilder(
        builder: (d, set) => AlertDialog(
          backgroundColor: C.bubble,
          title: Text('Compte de retrait'),
          content: SingleChildScrollView(
            child: Column(mainAxisSize: MainAxisSize.min, children: [
              SegmentedButton<String>(segments: [ButtonSegment(value: 'mobile_money', label: Text('Mobile Money')), ButtonSegment(value: 'bank', label: Text('Banque'))], selected: {kind}, onSelectionChanged: (s) => set(() => kind = s.first)),
              SizedBox(height: 8),
              TextField(controller: holder, decoration: InputDecoration(labelText: 'Nom du titulaire')),
              if (kind == 'mobile_money') ...[
                DropdownButtonFormField<String>(value: network, dropdownColor: C.menu, decoration: InputDecoration(labelText: 'Opérateur'), items: [for (final n in ['MTN MoMo', 'Moov Money', 'Celtiis Cash']) DropdownMenuItem(value: n, child: Text(n))], onChanged: (v) => set(() => network = v!)),
                TextField(controller: phone, keyboardType: TextInputType.phone, decoration: InputDecoration(labelText: 'Numéro (un code de vérification sera envoyé)')),
              ] else ...[
                TextField(controller: bank, decoration: InputDecoration(labelText: 'Banque')),
                TextField(controller: account, decoration: InputDecoration(labelText: 'Numéro de compte / IBAN')),
              ],
              if (err != null) Padding(padding: EdgeInsets.only(top: 8), child: Text(err!, style: TextStyle(color: Colors.redAccent, fontSize: 13))),
            ]),
          ),
          actions: [
            TextButton(onPressed: () => Navigator.pop(d), child: Text('Annuler', style: TextStyle(color: C.sub))),
            TextButton(
              onPressed: sending
                  ? null
                  : () async {
                      set(() {
                        sending = true;
                        err = null;
                      });
                      try {
                        final body = kind == 'mobile_money' ? {'kind': kind, 'network': network, 'phone': phone.text.trim(), 'holder': holder.text.trim()} : {'kind': kind, 'bankName': bank.text.trim(), 'accountNumber': account.text.trim(), 'holder': holder.text.trim()};
                        created = Map<String, dynamic>.from((await pay.addDestination(id, body, key))['destination']);
                        if (d.mounted) Navigator.pop(d);
                      } catch (e) {
                        set(() {
                          sending = false;
                          err = _msg(e);
                        });
                      }
                    },
              child: Text('Ajouter', style: TextStyle(color: C.green)),
            ),
          ],
        ),
      ),
    );
    if (created != null && created!['status'] == 'pending_verification') await _verify(created!);
    if (created != null && created!['status'] == 'pending_review' && mounted) toast(context, 'Compte bancaire en cours de validation');
    await _load();
  }

  Future<void> _verify(Map<String, dynamic> dest) async {
    final code = TextEditingController();
    String? err;
    await showDialog(
      context: context,
      builder: (d) => StatefulBuilder(
        builder: (d, set) => AlertDialog(
          backgroundColor: C.bubble,
          title: Text('Vérifier le numéro'),
          content: Column(mainAxisSize: MainAxisSize.min, children: [
            Text('Un code a été envoyé au ${dest['phone']}.', style: TextStyle(color: C.sub)),
            TextField(controller: code, keyboardType: TextInputType.number, decoration: InputDecoration(labelText: 'Code')),
            if (err != null) Padding(padding: EdgeInsets.only(top: 8), child: Text(err!, style: TextStyle(color: Colors.redAccent, fontSize: 13))),
          ]),
          actions: [
            TextButton(onPressed: () => Navigator.pop(d), child: Text('Plus tard', style: TextStyle(color: C.sub))),
            TextButton(
              onPressed: () async {
                try {
                  await pay.verifyDestination(id, '${dest['id']}', code.text.trim());
                  if (d.mounted) Navigator.pop(d);
                } catch (e) {
                  set(() => err = _msg(e));
                }
              },
              child: Text('Vérifier', style: TextStyle(color: C.green)),
            ),
          ],
        ),
      ),
    );
  }

  Widget _card(String k, String v, Color c) => Expanded(
        child: Container(
          margin: EdgeInsets.all(4),
          padding: EdgeInsets.symmetric(vertical: 16, horizontal: 10),
          decoration: BoxDecoration(color: C.bubble, borderRadius: BorderRadius.circular(14)),
          child: Column(children: [Text(v, style: TextStyle(fontSize: 19, fontWeight: FontWeight.w700, color: c)), SizedBox(height: 4), Text(k, style: TextStyle(color: C.sub, fontSize: 12.5))]),
        ),
      );

  Widget _h(String t) => Padding(padding: EdgeInsets.fromLTRB(16, 20, 16, 6), child: Text(t, style: TextStyle(fontSize: 16, fontWeight: FontWeight.w700)));

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: Text('Paiement et caisse', style: TextStyle(fontSize: 20, fontWeight: FontWeight.w500)), actions: [if (Services.pay != null) IconButton(icon: Icon(Icons.refresh), onPressed: _load)]),
      body: Services.pay == null
          ? Center(child: Padding(padding: EdgeInsets.all(30), child: Text('Le paiement en ligne est disponible lorsque l\'application est connectée au serveur.', textAlign: TextAlign.center, style: TextStyle(color: C.sub))))
          : loading
              ? Center(child: CircularProgressIndicator(color: C.green))
              : error != null
                  ? Center(child: Padding(padding: EdgeInsets.all(30), child: Column(mainAxisSize: MainAxisSize.min, children: [Text(error!, style: TextStyle(color: C.sub)), TextButton(onPressed: _load, child: Text('Réessayer'))])))
                  : status == 'inactive'
                      ? _inactive()
                      : status == 'active'
                          ? _active()
                          : Center(child: Padding(padding: EdgeInsets.all(30), child: Text(status == 'pending_review' ? 'Ta demande est en cours de vérification. Tu seras prévenu(e) dès que la caisse est activée.' : 'La caisse est suspendue${m?['suspendedReason'] != null ? ' : ${m!['suspendedReason']}' : ''}. Contacte le support.', textAlign: TextAlign.center, style: TextStyle(color: C.sub)))),
    );
  }

  Widget _inactive() => ListView(padding: EdgeInsets.all(18), children: [
        Text('Le paiement en ligne est facultatif', style: TextStyle(fontSize: 18, fontWeight: FontWeight.w700)),
        SizedBox(height: 10),
        Text('Sans le paiement en ligne, ta boutique fonctionne comme aujourd\'hui : tes clients te contactent et paient à la réception.\n\nEn l\'activant, tes clients peuvent payer par Mobile Money dans l\'application. L\'argent arrive dans ta caisse Whatstore : tu le retires quand tu veux vers ton compte Mobile Money ou bancaire.', style: TextStyle(color: C.sub, height: 1.45)),
        SizedBox(height: 14),
        _bullet('Commission de ${(Brand.commissionRate * 100).round()} % sur chaque vente payée en ligne'),
        _bullet('Fonds disponibles à la livraison de la commande'),
        _bullet('Retraits : frais de 1 % (minimum 100 F)'),
        SizedBox(height: 18),
        TextField(controller: legal, decoration: InputDecoration(labelText: 'Nom légal de l\'activité ou du titulaire', filled: true, fillColor: C.chip, border: OutlineInputBorder(borderRadius: BorderRadius.circular(12), borderSide: BorderSide.none))),
        SizedBox(height: 16),
        FilledButton(style: FilledButton.styleFrom(backgroundColor: C.green, foregroundColor: Colors.black, minimumSize: Size.fromHeight(50)), onPressed: busy ? null : _activate, child: busy ? SizedBox(width: 22, height: 22, child: CircularProgressIndicator(strokeWidth: 2.5, color: Colors.black)) : Text('Activer le paiement en ligne', style: TextStyle(fontSize: 16, fontWeight: FontWeight.w600))),
      ]);

  Widget _bullet(String t) => Padding(padding: EdgeInsets.symmetric(vertical: 3), child: Row(crossAxisAlignment: CrossAxisAlignment.start, children: [Icon(Icons.check_circle, size: 18, color: C.green), SizedBox(width: 8), Expanded(child: Text(t, style: TextStyle(color: C.sub)))]));

  Widget _active() {
    final avail = (m?['available'] as num?)?.toInt() ?? 0, pend = (m?['pending'] as num?)?.toInt() ?? 0;
    return RefreshIndicator(
      onRefresh: _load,
      child: ListView(padding: EdgeInsets.only(bottom: 40), children: [
        Padding(padding: EdgeInsets.fromLTRB(10, 10, 10, 0), child: Row(children: [_card('Disponible', '${fmtInt(avail)} F', C.green), _card('En attente de livraison', '${fmtInt(pend)} F', Colors.orange)])),
        Padding(padding: EdgeInsets.fromLTRB(14, 8, 14, 0), child: FilledButton.icon(style: FilledButton.styleFrom(backgroundColor: C.green, foregroundColor: Colors.black, minimumSize: Size.fromHeight(48)), onPressed: avail > 0 ? _withdraw : null, icon: Icon(Icons.south_west), label: Text('Retirer mon argent'))),
        _h('Comptes de retrait'),
        if (dests.isEmpty) Padding(padding: EdgeInsets.symmetric(horizontal: 16), child: Text('Aucun compte. Ajoute ton numéro Mobile Money ou ton compte bancaire.', style: TextStyle(color: C.sub))),
        for (final x in dests)
          ListTile(
            leading: Icon(x['kind'] == 'bank' ? Icons.account_balance : Icons.phone_android, color: C.sub),
            title: Text(x['kind'] == 'bank' ? '${x['bankName'] ?? 'Banque'} ${x['account'] ?? ''}' : '${x['network']} ${x['phone'] ?? ''}'),
            subtitle: Text('${x['holder']} · ${{'active': 'Vérifié', 'pending_verification': 'À vérifier', 'pending_review': 'En validation'}[x['status']] ?? x['status']}', style: TextStyle(color: x['status'] == 'active' ? C.green : Colors.orange, fontSize: 12.5)),
            onTap: x['status'] == 'pending_verification' ? () async { await _verify(Map<String, dynamic>.from(x)); _load(); } : null,
            trailing: IconButton(icon: Icon(Icons.delete_outline, color: C.sub), onPressed: () async { if (await confirmDialog(context, 'Supprimer ce compte ?', '', ok: 'Supprimer', danger: true)) { await pay.removeDestination(id, '${x['id']}'); _load(); } }),
          ),
        Align(alignment: Alignment.centerLeft, child: TextButton.icon(onPressed: _addDestination, icon: Icon(Icons.add), label: Text('Ajouter un compte'))),
        if (payouts.isNotEmpty) _h('Retraits'),
        for (final p in payouts.take(10))
          ListTile(
            dense: true,
            title: Text('${fmtInt((p['amount'] as num).toInt())} F · frais ${fmtInt((p['fee'] as num).toInt())} F'),
            subtitle: Text({'succeeded': 'Envoyé', 'processing': 'En cours', 'requested': 'En cours', 'failed': 'Échoué : fonds restitués'}[p['status']] ?? '${p['status']}', style: TextStyle(color: p['status'] == 'failed' ? Colors.redAccent : C.sub, fontSize: 12.5)),
          ),
        _h('Relevé de la caisse'),
        if (statement.isEmpty) Padding(padding: EdgeInsets.symmetric(horizontal: 16), child: Text('Aucun mouvement pour le moment.', style: TextStyle(color: C.sub))),
        for (final s in statement.take(40))
          ListTile(
            dense: true,
            title: Text('${s['label']}${('${s['ref']}').isEmpty ? '' : ' · ${s['ref']}'}'),
            subtitle: Text('${s['bucket'] == 'pending' ? 'En attente' : 'Disponible'} · ${fmtDate(DateTime.parse('${s['date']}'))}', style: TextStyle(color: C.sub, fontSize: 12)),
            trailing: Text('${(s['amount'] as num) > 0 ? '+' : ''}${fmtInt((s['amount'] as num).toInt())} F', style: TextStyle(fontWeight: FontWeight.w700, color: (s['amount'] as num) >= 0 ? C.green : C.text)),
          ),
      ]),
    );
  }
}
