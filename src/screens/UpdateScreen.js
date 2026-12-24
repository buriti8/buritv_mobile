import React, { useEffect } from 'react';
import { ActivityIndicator, BackHandler, Pressable, Text, View } from 'react-native';
import KeepAwake from 'react-native-keep-awake';
import { isTV } from '../constants/config';
import { C } from '../constants/colors';
import { styles } from '../styles/styles';
import { askInstallPermission, startApkUpdate } from '../utils/checkApkUpdate';

const mb = (bytes) => Math.round(bytes / 1048576);

// Android no deja que la app se reabra sola después de actualizarse
const REOPEN = 'Al terminar, la app se cierra sola. Vuelve a abrirla y listo.';

/**
 * Actualización obligatoria: ocupa el lugar de los canales hasta que se
 * instale la versión nueva. En TV el botón ya sale enfocado: basta con OK.
 */
export default function UpdateScreen({ update }) {
    const { phase, version, size, progress, message } = update;
    const busy = phase === 'downloading' || phase === 'installing';

    // Descargando o instalando, "atrás" no saca de la app
    useEffect(() => {
        if (!busy) return;
        KeepAwake.activate();
        const sub = BackHandler.addEventListener('hardwareBackPress', () => true);
        return () => {
            sub.remove();
            KeepAwake.deactivate();
        };
    }, [busy]);

    return (
        <View style={styles.loader}>
            <Text style={styles.logoText}>
                Buri<Text style={styles.brandAccent}>TV</Text>
            </Text>

            <View style={[styles.update, isTV && styles.updateTV]}>
                {phase === 'available' && (
                    <>
                        <Title>Hay una nueva versión</Title>
                        <Sub>Actualiza a la {version} para seguir viendo tus canales.</Sub>
                        <Button label="Actualizar" onPress={startApkUpdate} />
                    </>
                )}

                {phase === 'permission' && (
                    <>
                        <Title>Falta un permiso</Title>
                        <Sub>
                            En la pantalla que se abre, activa BuriTV y vuelve atrás. Solo se pide
                            una vez.
                        </Sub>
                        <Button key="permission" label="Dar permiso" onPress={askInstallPermission} />
                    </>
                )}

                {phase === 'downloading' && (
                    <>
                        <Title>Descargando actualización</Title>
                        {progress == null ? (
                            <ActivityIndicator size="large" color={C.accentSoft} />
                        ) : (
                            <>
                                <View style={styles.updateTrack}>
                                    <View
                                        style={[styles.updateFill, { width: `${progress * 100}%` }]}
                                    />
                                </View>
                                <Sub>
                                    {Math.floor(progress * 100)} % · {mb(progress * size)} de{' '}
                                    {mb(size)} MB
                                </Sub>
                            </>
                        )}
                        <Sub>{REOPEN}</Sub>
                    </>
                )}

                {phase === 'installing' && (
                    <>
                        <Title>Instalando</Title>
                        <ActivityIndicator size="large" color={C.accentSoft} />
                        <Sub>{REOPEN}</Sub>
                    </>
                )}

                {phase === 'error' && (
                    <>
                        <Title>No se pudo actualizar</Title>
                        <Sub>{message}</Sub>
                        <Button key="error" label="Reintentar" onPress={startApkUpdate} />
                    </>
                )}
            </View>
        </View>
    );
}

const Title = ({ children }) => (
    <Text style={[styles.statusTitle, isTV && styles.statusTitleTV]}>{children}</Text>
);

const Sub = ({ children }) => (
    <Text style={[styles.statusSub, isTV && styles.statusSubTV]}>{children}</Text>
);

const Button = ({ label, onPress }) => (
    <Pressable
        focusable={isTV}
        hasTVPreferredFocus
        onPress={onPress}
        style={({ focused, pressed }) => [
            styles.emptyBtn,
            isTV && styles.updateBtnTV,
            (focused || pressed) && styles.emptyBtnFocused,
        ]}
    >
        <Text style={[styles.emptyBtnText, isTV && styles.updateBtnTextTV]}>{label}</Text>
    </Pressable>
);
