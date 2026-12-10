<?php
/**
 * Plugin Name: Nova+ Leads
 * Description: Envoie chaque demande des formulaires du site (WPForms, Contact Form 7) dans le CRM Nova+. Réglages › Nova+ Leads.
 * Version: 1.0.0
 * Requires PHP: 7.4
 * Author: PIXTYSE
 * License: Proprietary
 */

if (!defined('ABSPATH')) exit;

const NOVA_PLUS_LEADS_OPTION = 'nova_plus_leads';
const NOVA_PLUS_LEADS_STATUS = 'nova_plus_leads_status';

function nova_plus_leads_settings() {
    $saved = get_option(NOVA_PLUS_LEADS_OPTION, []);
    return [
        'url' => isset($saved['url']) ? (string) $saved['url'] : '',
        'key' => isset($saved['key']) ? (string) $saved['key'] : '',
        'enabled' => !empty($saved['enabled']),
    ];
}

/* ---------- Construction du corps envoyé à Nova+ (fonctions pures, testables) ---------- */

function nova_plus_leads_clean($value, $max = 4000) {
    if (is_array($value)) $value = implode(', ', array_filter(array_map('strval', $value), 'strlen'));
    $value = trim(wp_strip_all_tags((string) $value));
    return function_exists('mb_substr') ? mb_substr($value, 0, $max) : substr($value, 0, $max);
}

function nova_plus_leads_key_of($label) {
    $label = remove_accents(strtolower((string) $label));
    return trim(preg_replace('/[^a-z0-9]+/', '_', $label), '_');
}

// Champ reconnu d'après son type, puis d'après son libellé ; null = champ libre gardé tel quel.
// $loose : un libellé qui parle du besoin (« Décrivez-nous votre besoin ») devient le message.
function nova_plus_leads_field_key($type, $label, $loose = true) {
    $by_type = ['name' => 'nom', 'email' => 'email', 'phone' => 'telephone', 'tel' => 'telephone', 'textarea' => 'message', 'address' => 'adresse'];
    if (isset($by_type[$type])) return $by_type[$type];
    $key = nova_plus_leads_key_of($label);
    $by_label = [
        'nom' => ['nom', 'nom_complet', 'nom_prenom', 'prenom_nom', 'your_name'],
        'prenom' => ['prenom'],
        'telephone' => ['telephone', 'tel', 'portable', 'mobile', 'numero_de_telephone', 'your_phone'],
        'email' => ['email', 'e_mail', 'mail', 'adresse_email', 'adresse_e_mail', 'your_email'],
        'ville' => ['ville', 'commune'],
        'code_postal' => ['code_postal', 'cp'],
        'adresse' => ['adresse', 'adresse_du_chantier'],
        'message' => ['message', 'your_message'],
    ];
    foreach ($by_label as $target => $labels) if (in_array($key, $labels, true)) return $target;
    if ($loose && preg_match('/besoin|projet|message|demande|travaux|description/', $key)) return 'message';
    return null;
}

// L'assistant « Demande de devis » du site range toutes ses réponses dans le message, une par ligne
// (« Profil : Particulier », « Budget : … », « Message : … »). On les remet chacune dans sa case.
function nova_plus_leads_split_summary(array $body) {
    if (empty($body['message'])) return $body;
    $lines = preg_split('/\r\n|\r|\n/', $body['message']);
    $labelled = preg_grep('/^[^:]{2,40} : /u', $lines);
    if (count($labelled) < 4) return $body;
    $answers = [];
    $current = null;
    foreach ($lines as $index => $line) {
        if ($index === 0 && stripos($line, 'demande de devis') !== false) { $body['form_name'] = 'Demande de devis'; continue; }
        if (preg_match('/^([^:]{2,40}) : (.*)$/u', $line, $m)) {
            $current = trim($m[1]);
            $answers[$current] = trim($m[2]);
        } elseif ($current === 'Message' && trim($line) !== '') {
            $answers[$current] .= "\n" . trim($line);
        }
    }
    $message = '';
    foreach ($answers as $label => $value) {
        if ($value === '' || $value === 'Non renseigné' || $label === 'Page') continue;
        $key = nova_plus_leads_field_key('text', $label, false);
        if ($key === 'message') { $message = $value; continue; }
        if ($key === null) $key = nova_plus_leads_clean($label, 80);
        if (!isset($body[$key]) || $body[$key] === '') $body[$key] = nova_plus_leads_clean($value, 300);
    }
    // Le message reste le texte libre du client ; à défaut, le type de travaux résume la demande.
    $body['message'] = $message !== '' ? $message : (isset($answers['Type de travaux']) && $answers['Type de travaux'] !== 'Non renseigné' ? 'Travaux : ' . $answers['Type de travaux'] : 'Demande de devis');
    return $body;
}

// $items : liste de [type, libellé, valeur].
function nova_plus_leads_payload(array $items, $form_name, $entry_id, $page_url) {
    $body = ['form_name' => nova_plus_leads_clean($form_name, 120)];
    if ($entry_id) $body['entry_id'] = (string) $entry_id;
    foreach ($items as $item) {
        list($type, $label, $value) = $item;
        $value = nova_plus_leads_clean($value);
        if ($value === '' || in_array($type, ['hidden', 'captcha', 'html', 'divider', 'pagebreak', 'file-upload'], true)) continue;
        $key = nova_plus_leads_field_key($type, $label);
        if ($key === null) $key = nova_plus_leads_clean($label, 80) ?: $type;
        if (!isset($body[$key])) $body[$key] = $value;
        elseif ($key === 'message') $body[$key] .= "\n" . $value;
    }
    $body = nova_plus_leads_split_summary($body);
    if (isset($body['prenom']) && isset($body['nom']) && stripos($body['nom'], $body['prenom']) === false) $body['nom'] = $body['prenom'] . ' ' . $body['nom'];
    unset($body['prenom']);
    if ($page_url) {
        $body['page_url'] = esc_url_raw($page_url);
        $query = wp_parse_url($page_url, PHP_URL_QUERY);
        if ($query) {
            parse_str($query, $params);
            foreach (['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term', 'gclid', 'fbclid'] as $utm) {
                if (!empty($params[$utm]) && is_string($params[$utm])) $body[$utm] = nova_plus_leads_clean($params[$utm], 300);
            }
        }
    }
    // Pour tester sur le vrai formulaire : un nom qui commence par « TEST NOVA » arrive marqué « lead de test ».
    if (isset($body['nom']) && stripos($body['nom'], 'test nova') === 0) $body['is_test'] = '1';
    return $body;
}

/* ---------- Envoi ---------- */

function nova_plus_leads_send(array $body) {
    $settings = nova_plus_leads_settings();
    if (!$settings['enabled'] || !$settings['url'] || !$settings['key']) return null;
    $response = wp_remote_post($settings['url'], [
        'headers' => ['Content-Type' => 'application/json', 'X-Nova-Key' => $settings['key']],
        'body' => wp_json_encode($body),
        'timeout' => 6,
    ]);
    if (is_wp_error($response)) {
        $status = ['ok' => false, 'at' => current_time('mysql'), 'message' => 'Nova+ injoignable : ' . $response->get_error_message()];
    } else {
        $code = (int) wp_remote_retrieve_response_code($response);
        $status = ['ok' => $code >= 200 && $code < 300, 'at' => current_time('mysql'), 'message' => 'Réponse Nova+ ' . $code . ($code >= 300 ? ' : ' . nova_plus_leads_clean(wp_remote_retrieve_body($response), 200) : '')];
    }
    update_option(NOVA_PLUS_LEADS_STATUS, $status, false);
    if (!$status['ok']) error_log('[Nova+ Leads] ' . $status['message']);
    return $status;
}

function nova_plus_leads_page_url() {
    // L'assistant de devis envoie la page d'origine (avec ses utm_*) dans page_url.
    if (!empty($_POST['page_url']) && is_string($_POST['page_url'])) return esc_url_raw(wp_unslash($_POST['page_url']));
    $referer = wp_get_referer();
    if (!$referer && !empty($_SERVER['HTTP_REFERER'])) $referer = wp_unslash($_SERVER['HTTP_REFERER']);
    // Un envoi en AJAX a pour référent admin-ajax.php : ce n'est pas la page du visiteur.
    return $referer && strpos((string) $referer, '/wp-admin/') === false ? (string) $referer : '';
}

// WPForms : après l'enregistrement de la demande (l'e-mail habituel part quand même).
add_action('wpforms_process_complete', function ($fields, $entry, $form_data, $entry_id) {
    $items = [];
    foreach ((array) $fields as $field) {
        $items[] = [isset($field['type']) ? $field['type'] : '', isset($field['name']) ? $field['name'] : '', isset($field['value']) ? $field['value'] : ''];
    }
    $title = isset($form_data['settings']['form_title']) ? $form_data['settings']['form_title'] : 'WPForms';
    nova_plus_leads_send(nova_plus_leads_payload($items, $title, $entry_id, nova_plus_leads_page_url()));
}, 10, 4);

// Contact Form 7 : après l'envoi de l'e-mail.
add_action('wpcf7_mail_sent', function ($form) {
    if (!class_exists('WPCF7_Submission')) return;
    $submission = WPCF7_Submission::get_instance();
    if (!$submission) return;
    $items = [];
    foreach ((array) $submission->get_posted_data() as $name => $value) {
        if (strpos((string) $name, '_') === 0) continue;
        $type = preg_match('/mail/', $name) ? 'email' : (preg_match('/tel|phone/', $name) ? 'phone' : (preg_match('/message/', $name) ? 'textarea' : 'text'));
        $items[] = [$type, str_replace('your-', '', $name), $value];
    }
    nova_plus_leads_send(nova_plus_leads_payload($items, $form->title(), '', (string) $submission->get_meta('url')));
});

/* ---------- Réglages › Nova+ Leads ---------- */

add_action('admin_menu', function () {
    add_options_page('Nova+ Leads', 'Nova+ Leads', 'manage_options', 'nova-plus-leads', 'nova_plus_leads_admin_page');
});

add_action('admin_post_nova_plus_leads_save', function () {
    if (!current_user_can('manage_options')) wp_die('Accès refusé');
    check_admin_referer('nova_plus_leads_save');
    $current = nova_plus_leads_settings();
    $key = isset($_POST['key']) ? trim(wp_unslash($_POST['key'])) : '';
    update_option(NOVA_PLUS_LEADS_OPTION, [
        'url' => isset($_POST['url']) ? esc_url_raw(trim(wp_unslash($_POST['url']))) : '',
        'key' => $key !== '' ? sanitize_text_field($key) : $current['key'],
        'enabled' => !empty($_POST['enabled']),
    ], false);
    wp_safe_redirect(admin_url('options-general.php?page=nova-plus-leads&saved=1'));
    exit;
});

add_action('admin_post_nova_plus_leads_test', function () {
    if (!current_user_can('manage_options')) wp_die('Accès refusé');
    check_admin_referer('nova_plus_leads_test');
    $body = nova_plus_leads_payload([
        ['name', 'Nom complet', 'TEST NOVA+ (branchement du site)'],
        ['email', 'E-mail', get_option('admin_email')],
        ['text', 'Ville', 'Lille'],
        ['textarea', 'Message', 'Lead de test envoyé depuis Réglages › Nova+ Leads. Exclu des statistiques.'],
    ], 'Test du branchement', '', home_url('/'));
    $status = nova_plus_leads_send($body);
    wp_safe_redirect(admin_url('options-general.php?page=nova-plus-leads&tested=' . ($status && $status['ok'] ? 'ok' : 'ko')));
    exit;
});

function nova_plus_leads_admin_page() {
    if (!current_user_can('manage_options')) return;
    $s = nova_plus_leads_settings();
    $last = get_option(NOVA_PLUS_LEADS_STATUS, null);
    ?>
    <div class="wrap">
        <h1>Nova+ Leads</h1>
        <p>Chaque demande envoyée par les formulaires du site (WPForms, Contact Form 7) est aussi transmise au CRM Nova+. L'e-mail habituel du formulaire continue de partir.</p>
        <?php if (isset($_GET['saved'])) : ?><div class="notice notice-success"><p>Réglages enregistrés.</p></div><?php endif; ?>
        <?php if (isset($_GET['tested'])) : ?><div class="notice notice-<?php echo $_GET['tested'] === 'ok' ? 'success' : 'error'; ?>"><p><?php echo $_GET['tested'] === 'ok' ? 'Lead de test reçu par Nova+ : il apparaît dans le CRM, marqué « test ».' : 'Le test a échoué : voir « Dernier envoi » ci-dessous.'; ?></p></div><?php endif; ?>
        <form method="post" action="<?php echo esc_url(admin_url('admin-post.php')); ?>">
            <input type="hidden" name="action" value="nova_plus_leads_save">
            <?php wp_nonce_field('nova_plus_leads_save'); ?>
            <table class="form-table" role="presentation">
                <tr><th scope="row"><label for="npl-url">Adresse Nova+</label></th>
                    <td><input id="npl-url" name="url" type="url" class="regular-text" value="<?php echo esc_attr($s['url']); ?>" placeholder="https://…/api/hooks/website">
                    <p class="description">Nova+ › Objectifs et réglages › Branchements des formulaires.</p></td></tr>
                <tr><th scope="row"><label for="npl-key">Clé du site</label></th>
                    <td><input id="npl-key" name="key" type="password" class="regular-text" autocomplete="off" value="" placeholder="<?php echo $s['key'] ? 'Clé enregistrée (laisser vide pour la garder)' : 'Coller la clé'; ?>">
                    <p class="description">La même valeur que la variable NOVA_WEBSITE_LEADS_KEY de Nova+.</p></td></tr>
                <tr><th scope="row">Envoi</th>
                    <td><label><input name="enabled" type="checkbox" value="1" <?php checked($s['enabled']); ?>> Transmettre les demandes à Nova+</label></td></tr>
            </table>
            <?php submit_button('Enregistrer'); ?>
        </form>
        <h2>Vérifier le branchement</h2>
        <p>Dernier envoi : <?php echo $last ? esc_html(($last['ok'] ? '✅ ' : '❌ ') . $last['message'] . ' (' . $last['at'] . ')') : 'aucun pour l’instant'; ?></p>
        <form method="post" action="<?php echo esc_url(admin_url('admin-post.php')); ?>">
            <input type="hidden" name="action" value="nova_plus_leads_test">
            <?php wp_nonce_field('nova_plus_leads_test'); ?>
            <?php submit_button('Envoyer un lead de test', 'secondary', 'submit', false, $s['enabled'] && $s['url'] && $s['key'] ? [] : ['disabled' => 'disabled']); ?>
        </form>
        <p class="description">Sur le vrai formulaire, un nom qui commence par « TEST NOVA » arrive aussi marqué « test » et reste hors des statistiques.</p>
    </div>
    <?php
}
